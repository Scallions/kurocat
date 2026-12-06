package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"strings"
	"time"
)

const (
	lanInvitePrefix = "kl1"
	lanServerName   = "room.kurocat.local"
	lanTicketSize   = 32
	maxLANAddresses = 8
	maxRoomAddress  = 3072
	lanTimeout      = 3 * time.Second
)

var (
	errLANUnreachable = errors.New("local room connection failed")
	errInvalidInvite  = errors.New("invalid room address")
)

type roomAddress struct {
	Tailcat string      `json:"tailcat,omitempty"`
	LAN     *lanAddress `json:"lan"`
}

type lanAddress struct {
	IPs    []netip.Addr `json:"ips"`
	Port   uint16       `json:"port"`
	Cert   []byte       `json:"cert"`
	Ticket []byte       `json:"ticket"`
}

func (address roomAddress) encode() (string, error) {
	if address.LAN == nil {
		return address.Tailcat, nil
	}
	encoded, err := json.Marshal(address)
	if err != nil {
		return "", err
	}
	value := lanInvitePrefix + base64.RawURLEncoding.EncodeToString(encoded)
	if len(value) > maxRoomAddress {
		return "", errInvalidInvite
	}
	return value, nil
}

func decodeRoomAddress(input string) (roomAddress, error) {
	if len(input) < 20 || len(input) > maxRoomAddress {
		return roomAddress{}, errInvalidInvite
	}
	if strings.HasPrefix(input, "tc") {
		return roomAddress{Tailcat: input}, nil
	}
	payload, ok := strings.CutPrefix(input, lanInvitePrefix)
	if !ok {
		return roomAddress{}, errInvalidInvite
	}
	encoded, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return roomAddress{}, errInvalidInvite
	}
	var address roomAddress
	if json.Unmarshal(encoded, &address) != nil {
		return roomAddress{}, errInvalidInvite
	}
	lan := address.LAN
	if lan == nil || len(lan.IPs) == 0 || len(lan.IPs) > maxLANAddresses || lan.Port == 0 ||
		len(lan.Cert) == 0 || len(lan.Ticket) != lanTicketSize ||
		(address.Tailcat != "" && !strings.HasPrefix(address.Tailcat, "tc")) {
		return roomAddress{}, errInvalidInvite
	}
	for _, ip := range lan.IPs {
		if !ip.IsPrivate() {
			return roomAddress{}, errInvalidInvite
		}
	}
	return address, nil
}

func localNetworks() []netip.Prefix {
	addresses, _ := net.InterfaceAddrs()
	var networks []netip.Prefix
	for _, address := range addresses {
		network, err := netip.ParsePrefix(address.String())
		if err == nil && network.Addr().IsPrivate() {
			networks = append(networks, network)
		}
	}
	return networks
}

func listenLAN() (net.Listener, *lanAddress, error) {
	var ips []netip.Addr
	seen := make(map[netip.Addr]bool)
	for _, network := range localNetworks() {
		ip := network.Addr()
		if !seen[ip] {
			seen[ip] = true
			ips = append(ips, ip)
		}
		if len(ips) == maxLANAddresses {
			break
		}
	}
	if len(ips) == 0 {
		return nil, nil, errLANUnreachable
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	now := time.Now()
	template := &x509.Certificate{
		DNSNames:    []string{lanServerName},
		NotBefore:   now.Add(-24 * time.Hour),
		NotAfter:    now.AddDate(1, 0, 0),
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	cert, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, nil, err
	}
	ticket := make([]byte, lanTicketSize)
	if _, err := rand.Read(ticket); err != nil {
		return nil, nil, err
	}
	listener, err := net.ListenTCP("tcp", &net.TCPAddr{})
	if err != nil {
		return nil, nil, err
	}
	config := &tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{{Certificate: [][]byte{cert}, PrivateKey: key}},
	}
	return tls.NewListener(listener, config), &lanAddress{
		IPs: ips, Port: uint16(listener.Addr().(*net.TCPAddr).Port), Cert: cert, Ticket: ticket,
	}, nil
}

func acceptLAN(conn net.Conn, ticket []byte) bool {
	remote, ok := conn.RemoteAddr().(*net.TCPAddr)
	if !ok || !remote.AddrPort().Addr().Unmap().IsPrivate() {
		return false
	}
	if conn.SetDeadline(time.Now().Add(lanTimeout)) != nil {
		return false
	}
	var presented [lanTicketSize]byte
	if _, err := io.ReadFull(conn, presented[:]); err != nil || subtle.ConstantTimeCompare(presented[:], ticket) != 1 {
		return false
	}
	_, err := conn.Write([]byte{1})
	return err == nil && conn.SetDeadline(time.Time{}) == nil
}

func (lan lanAddress) candidates() []netip.Addr {
	var candidates []netip.Addr
	networks := localNetworks()
	for _, ip := range lan.IPs {
		for _, network := range networks {
			if network.Contains(ip) {
				candidates = append(candidates, ip)
				break
			}
		}
	}
	return candidates
}

func (lan lanAddress) dial(ctx context.Context, candidates []netip.Addr) net.Conn {
	cert, err := x509.ParseCertificate(lan.Cert)
	if err != nil {
		return nil
	}
	// Each invitation trusts only the certificate generated for this room.
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	dialer := &tls.Dialer{Config: &tls.Config{MinVersion: tls.VersionTLS13, ServerName: lanServerName, RootCAs: roots}}
	ctx, cancel := context.WithTimeout(ctx, lanTimeout)
	defer cancel()
	deadline, _ := ctx.Deadline()
	results := make(chan net.Conn)
	for _, ip := range candidates {
		go func() {
			conn, _ := dialer.DialContext(ctx, "tcp", netip.AddrPortFrom(ip, lan.Port).String())
			if conn != nil && !presentLANTicket(conn, lan.Ticket, deadline) {
				_ = conn.Close()
				conn = nil
			}
			select {
			case results <- conn:
			case <-ctx.Done():
				if conn != nil {
					_ = conn.Close()
				}
			}
		}()
	}
	for range candidates {
		select {
		case conn := <-results:
			if conn != nil {
				return conn
			}
		case <-ctx.Done():
			return nil
		}
	}
	return nil
}

func presentLANTicket(conn net.Conn, ticket []byte, deadline time.Time) bool {
	if conn.SetDeadline(deadline) != nil {
		return false
	}
	if _, err := conn.Write(ticket); err != nil {
		return false
	}
	var response [1]byte
	_, err := io.ReadFull(conn, response[:])
	return err == nil && response[0] == 1 && conn.SetDeadline(time.Time{}) == nil
}
