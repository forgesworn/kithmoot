package main

import (
	"log"
	"net"
	"os"
	"os/signal"
	"syscall"

	"github.com/pion/turn/v4"
)

func main() {
	bind := net.ParseIP(os.Getenv("KITHMOOT_MIXED_TURN_IP"))
	password := os.Getenv("KITHMOOT_MIXED_TURN_SECRET")
	if bind == nil || bind.To4() == nil || !bind.IsPrivate() || len(password) < 24 {
		log.Fatal("the call fixture requires a private IPv4 interface and a test password")
	}

	socket, err := net.ListenPacket("udp4", net.JoinHostPort(bind.String(), "45624"))
	if err != nil {
		log.Fatal(err)
	}
	const realm = "kithmoot-test"
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		AuthHandler: func(username, requestedRealm string, _ net.Addr) ([]byte, bool) {
			if username != "desktop-fixture" || requestedRealm != realm {
				return nil, false
			}
			return turn.GenerateAuthKey(username, realm, password), true
		},
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn: socket,
			RelayAddressGenerator: &turn.RelayAddressGeneratorPortRange{
				RelayAddress: bind, Address: bind.String(), MinPort: 45630, MaxPort: 45642,
			},
			PermissionHandler: func(_ net.Addr, peer net.IP) bool {
				return peer.Equal(bind)
			},
		}},
	})
	if err != nil {
		log.Fatal(err)
	}
	log.Print("TURN fixture ready")
	defer server.Close()
	done := make(chan os.Signal, 1)
	signal.Notify(done, syscall.SIGINT, syscall.SIGTERM)
	<-done
}
