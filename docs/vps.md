# On one server

Everything on one virtual server with HTTPS in front, as it was done on Testnet, with one core and 2 GB: any provider that gives root access to
a virtual machine of its own (KVM) will do. [Self-hosting](self-hosting.md) says what the parts are for. For
Mainnet, the keys belong into a KMS or Vault, and Postgres on more than one machine.

## The server

Two cores, 4 GB of memory (it runs in less than 1 GB; building the images takes more), 40 GB of disk, Ubuntu
24.04, a public IPv4 address. Log in with an SSH key, as root:

```sh
apt-get update && apt-get -y upgrade && apt-get -y install git ufw unattended-upgrades
curl -fsSL https://get.docker.com | sh        # unless Docker is there
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable
```

A name has to lead to the server, for the certificate: an `A` record of a domain of yours. To try things out
without one, `<address with dashes>.sslip.io` does (`203-0-113-7.sslip.io` for 203.0.113.7).

## MuxLedger

```sh
git clone https://bitbucket.org/crackedstudios/muxledger.git /opt/muxledger && cd /opt/muxledger
sh deploy/setup.sh                            # writes deploy/.env with fresh secrets, mode 600
```

In `deploy/.env`: the network and its RPCs (`RECONCILE_RPC_URL` at another provider), `SUBMITTER=direct` and
`SUBMITTER_SECRET_KEYS`, `TRUST_PROXY=1`, `PUBLIC_PAY=true`, and `DOMAIN=<the name>`. Then:

```sh
alias mux='docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.proxy.yml --profile pay'
mux build migrate && mux build dashboard && mux up -d
mux run --rm cli doctor
```

The internet sees `https://<the name>/v1/...` and the pay page, `https://<the name>/pay/<W address>`, and
nothing else. The dashboard is reached through SSH, and is not for anybody else:

```sh
ssh -L 3000:127.0.0.1:3000 root@<server>      # then http://localhost:3000, with an API key
```

(Browsers take `localhost` for secure, so the session cookie works there.)

Or from any browser, as a site of its own, with a password in front of the sign-in page, so that strangers do not get
as far as that. In `deploy/sites/dashboard.caddy`, which is not part of the repository:

```
dashboard.example.com {
	header Strict-Transport-Security "max-age=31536000"
	header -Server
	basic_auth {
		admin <hash>
	}
	reverse_proxy dashboard:3000 {
		header_up -Authorization
	}
}
```

```sh
openssl rand -hex 24                          # the password: long and random, so it need not be slow to check
docker run --rm -it caddy:2-alpine caddy hash-password --algorithm bcrypt --bcrypt-cost 8     # its hash
mux up -d --no-build --force-recreate proxy
```

Or it runs [on Vercel](vercel.md), and asks the API over HTTPS.

## Bringing a database along

Only one of them may make payouts. Stop the old one first, and then, with the new one up once so that its
roles are there:

```sh
mux stop api ingestor withdrawals webhooks reconciler dashboard pay proxy
ssh <old machine> 'pg_dump -U muxledger -d muxledger --no-owner --no-privileges --clean --if-exists' \
  | docker exec -i muxledger-postgres-1 psql -q -v ON_ERROR_STOP=1 -U muxledger -d muxledger
mux run --rm migrate migrate                  # grants the roles what they need
mux up -d
mux run --rm cli doctor && mux run --rm cli verify
```

`SUBMITTER`, `SUBMITTER_SECRET_KEYS` and the operator's key come last, when the old one has stopped for good. If that
key had another name there: `mux run --rm cli tenant update <business> --operator-key local:OPERATOR_SECRET_KEY`.

`MUXLEDGER_ENCRYPTION_KEY` has to be the old one, or webhook secrets have to be set again. MuxLedger notices that
the database is another one, and for some minutes no payout fails that a forgotten signature could still make.

## Backups

Every night, for instance as `/usr/local/sbin/muxledger-backup`, from `/etc/cron.d`:

```sh
#!/bin/sh
set -eu
umask 077
d=/var/backups/muxledger
mkdir -p "$d"
f="$d/muxledger-$(date +%F).dump"
docker exec muxledger-postgres-1 pg_dump -U muxledger -Fc muxledger > "$f.part"
docker exec -i muxledger-postgres-1 pg_restore --list < "$f.part" > /dev/null
mv "$f.part" "$f"
find "$d" -name 'muxledger-*.dump' -mtime +14 -delete
```

Copy them to somewhere else than that server, and `deploy/.env` and the output of `tenant create` to somewhere else
again. Try to restore one.

## A new version

```sh
git pull && mux build migrate && mux build dashboard && mux up -d
```

## A small server

With 2 GB, or one core, build elsewhere, also on another kind of processor, and bring the images along:

```sh
docker build --platform linux/amd64 -f deploy/Dockerfile --target app -t muxledger .
docker build --platform linux/amd64 -f deploy/Dockerfile --target dashboard -t muxledger-dashboard .
docker save muxledger muxledger-dashboard | gzip | ssh <server> 'gunzip | docker load'
```

and there `git pull && mux up -d --no-build`. `SERVICE_MEMORY=256m` is enough for each service, with 2 GB of swap for
when all of them start at once.

## Another app on the same server

The proxy can serve another app of yours as well, from a site of its own, while the app and MuxLedger's services cannot
reach each other. The app's container joins the network `neighbours`, which only the proxy is on with it, at the fixed
address `10.89.0.2`:

```sh
docker network create --internal --subnet 10.89.0.0/24 neighbours
```

`mux` takes `-f deploy/docker-compose.neighbours.yml` too, and the app's site goes in `deploy/sites`, for example
`deploy/sites/app.caddy`:

```
app.example.com {
	header Strict-Transport-Security "max-age=31536000"
	header -Server
	reverse_proxy app:8080
}
```

```sh
mux up -d --no-build --force-recreate proxy
```

The proxy tells the app who is asking (`X-Forwarded-For`); the app believes that from `10.89.0.2` only. It reaches the
internet by a network of its own, as `neighbours` has no way out, and its backups and its memory limit are its own.
