use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

const MAX_FRAME_BYTES: usize = 32 * 1024;
// JSON string escaping and envelope fields, matching room-transport/main.go.
const MAX_EVENT_BYTES: usize = 2 * MAX_FRAME_BYTES + 1024;
const MAX_ROOM_ADDRESS_BYTES: usize = 3072;

static TUNNEL: Mutex<Option<Tunnel>> = Mutex::new(None);

struct Tunnel {
    run: u32,
    child: Child,
    stdin: ChildStdin,
}

#[derive(Deserialize)]
pub(crate) struct TunnelStart {
    pub run: u32,
    pub mode: String,
    pub address: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct TunnelMessage {
    pub run: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub peer: Option<String>,
    pub data: Option<String>,
}

fn helper_path() -> Option<PathBuf> {
    let binary = if cfg!(windows) {
        "kurocat-room.exe"
    } else {
        "kurocat-room"
    };
    let executable = std::env::current_exe().ok()?;
    let installed = executable.parent()?.join(binary);
    if installed.is_file() {
        return Some(installed);
    }
    if cfg!(debug_assertions) {
        let development = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.cache/kurocat-room")
            .join(binary);
        if development.is_file() {
            return Some(development);
        }
    }
    None
}

pub(crate) fn valid_room_address(value: &str) -> bool {
    value.len() >= 20
        && value.len() <= MAX_ROOM_ADDRESS_BYTES
        && (value.starts_with("tc") || value.starts_with("kl1"))
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn command(input: &mut ChildStdin, value: &impl Serialize) -> Result<(), String> {
    serde_json::to_writer(&mut *input, value).map_err(|_| "network".to_string())?;
    input.write_all(b"\n").map_err(|_| "network".to_string())
}

fn terminate(mut tunnel: Tunnel) {
    drop(tunnel.stdin);
    let deadline = Instant::now() + Duration::from_millis(450);
    while Instant::now() < deadline {
        match tunnel.child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => thread::sleep(Duration::from_millis(15)),
            Err(_) => break,
        }
    }
    let _ = tunnel.child.kill();
    let _ = tunnel.child.wait();
}

fn read_events(mut reader: impl BufRead, mut emit: impl FnMut(Value)) -> io::Result<()> {
    let mut line = Vec::new();
    loop {
        line.clear();
        let bytes = reader
            .by_ref()
            .take((MAX_EVENT_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)?;
        if bytes == 0 {
            return Ok(());
        }
        if bytes > MAX_EVENT_BYTES {
            if line.last() != Some(&b'\n') {
                reader.skip_until(b'\n')?;
            }
            continue;
        }
        if let Ok(event) = serde_json::from_slice(&line) {
            emit(event);
        }
    }
}

pub(crate) fn start(
    input: TunnelStart,
    emit: impl Fn(Value) + Send + 'static,
) -> Result<(), String> {
    match input.mode.as_str() {
        "host" if input.address.is_none() => {}
        "join" if input.address.as_deref().is_some_and(valid_room_address) => {}
        _ => return Err("invalid_invite".to_string()),
    }
    let path = helper_path().ok_or_else(|| "tailcat_unavailable".to_string())?;
    let mut running = TUNNEL.lock().map_err(|_| "network".to_string())?;
    if let Some(previous) = running.take() {
        terminate(previous);
    }

    let mut process = Command::new(path);
    process
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        process.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = process
        .spawn()
        .map_err(|_| "tailcat_unavailable".to_string())?;
    let stdin = child.stdin.take().expect("piped helper stdin");
    let stdout = child.stdout.take().expect("piped helper stdout");
    let mut next = Tunnel {
        run: input.run,
        child,
        stdin,
    };
    if let Err(err) = command(
        &mut next.stdin,
        &json!({ "type": input.mode, "address": input.address }),
    ) {
        terminate(next);
        return Err(err);
    }

    let run = input.run;
    let worker = thread::Builder::new()
        .name("kurocat-room-io".into())
        .spawn(move || {
            let _ = read_events(BufReader::new(stdout), |event| {
                emit(json!({ "run": run, "event": event }));
            });
            emit(json!({ "run": run, "event": { "type": "closed" } }));
        });
    if worker.is_err() {
        terminate(next);
        return Err("network".to_string());
    }
    *running = Some(next);
    Ok(())
}

pub(crate) fn write(input: TunnelMessage) -> Result<(), String> {
    if input.peer.as_deref().is_some_and(|peer| {
        peer.is_empty() || peer.len() > 12 || !peer.bytes().all(|byte| byte.is_ascii_digit())
    }) {
        return Err("invalid_request".to_string());
    }
    match input.kind.as_str() {
        "close" if input.peer.is_some() => {}
        "frame"
            if input.data.as_ref().is_some_and(|data| {
                !data.is_empty() && data.len() < MAX_FRAME_BYTES && !data.contains(['\r', '\n'])
            }) => {}
        _ => return Err("invalid_request".to_string()),
    }
    let mut running = TUNNEL.lock().map_err(|_| "network".to_string())?;
    let tunnel = running
        .as_mut()
        .filter(|current| current.run == input.run)
        .ok_or_else(|| "network".to_string())?;
    command(&mut tunnel.stdin, &input)
}

pub(crate) fn stop(run: Option<u32>) {
    if let Ok(mut running) = TUNNEL.lock() {
        if run.is_none() || running.as_ref().map(|tunnel| tunnel.run) == run {
            if let Some(tunnel) = running.take() {
                terminate(tunnel);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_overlong_event_and_keeps_reading() {
        let mut input = b"{\"type\":\"ready\"}\n".to_vec();
        input.extend(std::iter::repeat_n(b' ', MAX_EVENT_BYTES + 32));
        input.extend_from_slice(b"\n{\"type\":\"open\",\"peer\":\"1\"}\n");
        let mut events = Vec::new();
        read_events(input.as_slice(), |event| events.push(event)).unwrap();
        assert_eq!(
            events,
            [
                json!({ "type": "ready" }),
                json!({ "type": "open", "peer": "1" })
            ]
        );
    }
}
