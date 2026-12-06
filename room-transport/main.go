// kurocat-room connects only the room protocol. The app owns room state and launches
// this helper with private stdin/stdout pipes for the lifetime of a room connection.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/tailscale/tailcat"
)

const (
	roomPort     = 4174
	maxFrameSize = 32 * 1024
	// Allow JSON string escaping and envelope fields. Keep in sync with room_tunnel.rs.
	maxPipeLineSize  = 2*maxFrameSize + 1024
	maxPeers         = 24
	hostSetupTimeout = 15 * time.Second
	joinSetupTimeout = 30 * time.Second
	keepAlive        = 5 * time.Second
)

var errRelayTimeout = errors.New("Tailcat relay handshake timed out")

type message struct {
	Type    string `json:"type"`
	Address string `json:"address,omitempty"`
	Peer    string `json:"peer,omitempty"`
	Data    string `json:"data,omitempty"`
	Code    string `json:"code,omitempty"`
}

type conductor struct {
	mu     sync.Mutex
	encode *json.Encoder
}

func (c *conductor) emit(event message) {
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = c.encode.Encode(event)
}

type peer struct {
	conn net.Conn
	send chan string
	done chan struct{}
	once sync.Once
}

func newPeer(conn net.Conn) *peer {
	return &peer{conn: conn, send: make(chan string, 32), done: make(chan struct{})}
}

func (p *peer) close() {
	p.once.Do(func() {
		close(p.done)
		_ = p.conn.Close()
	})
}

func (p *peer) queue(data string) {
	if len(data) == 0 || len(data) >= maxFrameSize {
		p.close()
		return
	}
	select {
	case p.send <- data:
	case <-p.done:
	default:
		p.close()
	}
}

func (p *peer) writeFrames() {
	ticker := time.NewTicker(keepAlive)
	defer ticker.Stop()
	defer p.close()
	for {
		var data string
		select {
		case data = <-p.send:
		case <-ticker.C:
			// A blank line is a transport heartbeat. Room messages are JSON lines.
		case <-p.done:
			return
		}
		if p.conn.SetWriteDeadline(time.Now().Add(keepAlive)) != nil {
			return
		}
		if _, err := io.WriteString(p.conn, data+"\n"); err != nil {
			return
		}
	}
}

func (p *peer) readFrames(emit func(string)) {
	go p.writeFrames()
	defer p.close()
	scanner := bufio.NewScanner(p.conn)
	scanner.Buffer(make([]byte, 4096), maxFrameSize)
	for {
		if p.conn.SetReadDeadline(time.Now().Add(4*keepAlive)) != nil || !scanner.Scan() {
			return
		}
		data := scanner.Bytes()
		if len(data) == 0 {
			continue
		}
		if !utf8.Valid(data) || !json.Valid(data) {
			return
		}
		emit(string(data))
	}
}

func silence(string, ...any) {}

func readCommands(ctx context.Context, scanner *bufio.Scanner, cancel context.CancelFunc) <-chan message {
	commands := make(chan message, 16)
	go func() {
		defer cancel()
		for scanner.Scan() {
			var msg message
			if json.Unmarshal(scanner.Bytes(), &msg) != nil {
				continue
			}
			select {
			case commands <- msg:
			case <-ctx.Done():
				return
			}
		}
	}()
	return commands
}

func host(ctx context.Context, out *conductor, commands <-chan message) error {
	localListener, lan, _ := listenLAN()
	server := &tailcat.Server{Logf: silence}
	defer server.Close()
	setup, cancel := context.WithTimeout(ctx, hostSetupTimeout)
	defer cancel()
	relayListener, err := server.Listen(setup, "tcp", ":"+strconv.Itoa(roomPort))
	if err != nil && localListener == nil {
		return err
	}

	var peers sync.Map
	var sequence atomic.Uint64
	var accepting, serving sync.WaitGroup
	slots := make(chan struct{}, maxPeers)
	listenersClosed := make(chan struct{})
	defer func() {
		if localListener != nil {
			_ = localListener.Close()
		}
		if relayListener != nil {
			_ = relayListener.Close()
		}
		accepting.Wait()
		peers.Range(func(_, value any) bool {
			value.(*peer).close()
			return true
		})
		serving.Wait()
		if relayListener != nil {
			drain, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
			defer cancel()
			_ = server.DrainTCP(drain)
		}
	}()
	address := roomAddress{LAN: lan}
	if relayListener != nil {
		address.Tailcat = string(server.TailcatAddr())
	}
	encoded, err := address.encode()
	if err != nil || ctx.Err() != nil {
		return err
	}
	out.emit(message{Type: "ready", Address: encoded})

	accept := func(listener net.Listener, ticket []byte) {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			select {
			case slots <- struct{}{}:
			default:
				_ = conn.Close()
				continue
			}
			id := strconv.FormatUint(sequence.Add(1), 10)
			peer := newPeer(conn)
			peers.Store(id, peer)
			serving.Go(func() {
				defer func() {
					peer.close()
					peers.Delete(id)
					<-slots
				}()
				if ticket != nil && !acceptLAN(conn, ticket) {
					return
				}
				out.emit(message{Type: "open", Peer: id})
				peer.readFrames(func(raw string) {
					out.emit(message{Type: "frame", Peer: id, Data: raw})
				})
				out.emit(message{Type: "close", Peer: id})
			})
		}
	}
	if localListener != nil {
		accepting.Go(func() { accept(localListener, lan.Ticket) })
	}
	if relayListener != nil {
		accepting.Go(func() { accept(relayListener, nil) })
	}
	go func() {
		accepting.Wait()
		close(listenersClosed)
	}()

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-listenersClosed:
			return net.ErrClosed
		case cmd := <-commands:
			value, ok := peers.Load(cmd.Peer)
			if ok {
				forwardCommand(value.(*peer), cmd)
			}
		}
	}
}

func forwardCommand(p *peer, cmd message) {
	switch cmd.Type {
	case "frame":
		p.queue(cmd.Data)
	case "close":
		p.close()
	}
}

func dialTailcat(setup context.Context, client *tailcat.Client) (net.Conn, error) {
	_, err := client.Ping(setup)
	if errors.Is(err, context.DeadlineExceeded) && setup.Err() == nil {
		// Tailcat bounds each relay handshake to ten seconds. A second
		// attempt can use the same client as its relay connection comes up.
		_, err = client.Ping(setup)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return nil, errRelayTimeout
	}
	if err != nil {
		return nil, err
	}
	return client.DialTCPPort(setup, roomPort)
}

func join(ctx context.Context, out *conductor, commands <-chan message, encoded string) error {
	address, err := decodeRoomAddress(encoded)
	if err != nil {
		return err
	}
	setup, cancel := context.WithTimeout(ctx, joinSetupTimeout)
	defer cancel()
	var conn net.Conn
	var triedLAN bool
	if address.LAN != nil {
		candidates := address.LAN.candidates()
		if len(candidates) > 0 {
			triedLAN = true
			conn = address.LAN.dial(setup, candidates)
		}
	}
	if conn == nil {
		if address.Tailcat == "" {
			return errLANUnreachable
		}
		client := &tailcat.Client{Server: tailcat.Addr(address.Tailcat), Logf: silence}
		defer client.Close()
		conn, err = dialTailcat(setup, client)
		if err != nil {
			if triedLAN {
				return errLANUnreachable
			}
			return err
		}
	}
	p := newPeer(conn)
	defer p.close()
	out.emit(message{Type: "ready"})
	go p.readFrames(func(raw string) { out.emit(message{Type: "frame", Data: raw}) })

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-p.done:
			return net.ErrClosed
		case cmd := <-commands:
			forwardCommand(p, cmd)
		}
	}
}

func run(in io.Reader, out io.Writer) {
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 4096), maxPipeLineSize)
	var start message
	if !scanner.Scan() || json.Unmarshal(scanner.Bytes(), &start) != nil {
		return
	}

	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	events := &conductor{encode: encoder}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	commands := readCommands(ctx, scanner, cancel)

	var err error
	switch start.Type {
	case "host":
		err = host(ctx, events, commands)
	case "join":
		err = join(ctx, events, commands, start.Address)
	default:
		err = fmt.Errorf("unknown room mode")
	}
	if err != nil && ctx.Err() == nil {
		failure := message{Type: "failed"}
		switch {
		case errors.Is(err, errRelayTimeout):
			failure.Code = "tailcat_relay_timeout"
		case errors.Is(err, errLANUnreachable):
			failure.Code = "room_lan_unreachable"
		case errors.Is(err, errInvalidInvite):
			failure.Code = "invalid_invite"
		}
		events.emit(failure)
	}
}

func main() {
	run(os.Stdin, os.Stdout)
}
