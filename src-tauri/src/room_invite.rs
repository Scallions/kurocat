use crate::room_tunnel::valid_room_address;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;

const PREFIX: &str = "kurocat://room/";
const FORWARDED_INVITE: &str = "kurocat.room-invite";
static PENDING: Mutex<Option<String>> = Mutex::new(None);

fn valid(invite: &str) -> bool {
    let Some((address, code)) = invite
        .strip_prefix(PREFIX)
        .and_then(|value| value.split_once('/'))
    else {
        return false;
    };
    valid_room_address(address)
        && code.len() == 8
        && code
            .bytes()
            .all(|byte| b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ".contains(&byte))
}

pub(crate) fn remember(invite: String) -> bool {
    if !valid(&invite) {
        return false;
    }
    PENDING
        .lock()
        .map(|mut pending| *pending = Some(invite))
        .is_ok()
}

pub(crate) fn take() -> Option<String> {
    PENDING.lock().ok()?.take()
}

// Windows and Linux launch a second process for an invite when KuroCat is already open.
// Transfer the invite to the original process without opening it or logging its address.
pub(crate) fn forward_cli_invite(dir: &Path, args: impl IntoIterator<Item = String>) {
    let Some(invite) = args.into_iter().find(|arg| valid(arg)) else {
        return;
    };
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let temp = dir.join(format!("{FORWARDED_INVITE}.{}", std::process::id()));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Ok(mut file) = options.open(&temp) {
        let result = file.write_all(invite.as_bytes());
        drop(file);
        if result.is_err() || fs::rename(&temp, dir.join(FORWARDED_INVITE)).is_err() {
            let _ = fs::remove_file(temp);
        }
    }
}

pub(crate) fn take_forwarded(dir: &Path) -> Option<String> {
    let taken = dir.join(format!("{FORWARDED_INVITE}.reading"));
    fs::rename(dir.join(FORWARDED_INVITE), &taken).ok()?;
    let mut invite = String::new();
    let result =
        fs::File::open(&taken).and_then(|file| file.take(3200).read_to_string(&mut invite));
    let _ = fs::remove_file(taken);
    result.ok()?;
    valid(&invite).then_some(invite)
}

#[cfg(test)]
mod tests {
    use super::*;

    const INVITE: &str = "kurocat://room/tc0123456789abcdefABCD/ABCDEFG2";

    #[test]
    fn forwards_only_room_invites_to_the_other_instance_once() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap();
        let dir = std::env::temp_dir().join(format!(
            "kurocat-room-invite-test-{}-{}",
            std::process::id(),
            now.as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        forward_cli_invite(
            &dir,
            [
                String::from("https://example.org"),
                INVITE.to_string(),
                "--mcp".into(),
            ],
        );
        assert_eq!(take_forwarded(&dir).as_deref(), Some(INVITE));
        assert!(take_forwarded(&dir).is_none());
        assert!(valid("kurocat://room/kl1BCDEFGHIJKLMNOPQRSTUVWXy-z_/ABCDEFG2"));
        assert!(!valid("kurocat://room/tc0123456789abcdefABCD/ABCDEFG0"));
        assert!(!valid(
            "kurocat://room/tc0123456789abcdefABCD/ABCDEFG2?other=true"
        ));
        fs::remove_dir_all(dir).unwrap();
    }
}
