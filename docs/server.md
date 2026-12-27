# Run a server on Linux

A server coordinates the work of a team. It needs a Linux machine with systemd and glibc 2.35 or later, a regular user, a network connection and a small disk. It needs no screen. Unpack the archive as described in the [README](../README.md#linux).

## Install

```sh
./install.sh --server https://mergeyard.example.com
```

The service then also runs while nobody is signed in to the machine. If the installer may not allow that itself, it shows the one command that needs `sudo`. At the end it shows a one-time code for the first sign-in. `mergeyard pair` creates another one. It grants administrator access. Use Members for project viewers.

## HTTPS

MergeYard listens only on `127.0.0.1:8480`. A proxy on the same machine provides HTTPS. This is all that [Caddy](https://caddyserver.com) needs:

```
mergeyard.example.com {
	reverse_proxy 127.0.0.1:8480
}
```

With nginx, use this in the `server` block that has your certificate:

```
client_max_body_size 64m;
location / {
    proxy_pass http://127.0.0.1:8480;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $http_connection;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

Another proxy has to do the same: keep the host name with its port, set `X-Forwarded-Proto` to `https`, pass on WebSocket connections and not collect responses. Only the address from the installation works then, also on the server itself. A certificate of your company's own authority works if the system of each connected computer trusts it.

## Where jobs run

Jobs run on [computers that you connect](computers.md). Add `--local` if they may also run on the server, with all rights of the user who installed it.

## Try it without a domain

To try a server without a domain, leave out the address. Run `ssh -N -L 8480:127.0.0.1:8480 user@server` on your computer and open http://127.0.0.1:8480. Other computers cannot be connected this way.

## Settings

The settings are in `~/.config/mergeyard/server.env`: `MERGEYARD_ORIGIN` is the address, `MERGEYARD_LOCAL=1` lets jobs run on this machine, and `MERGEYARD_PORT` replaces port 8480. They apply after a restart of the service. The data is in `~/.local/share/mergeyard`.

## Update

Install the same version on the server and on every connected computer. Choose **Stop after active jobs** in Health first. Then run `./install.sh` from the new archive on each machine, without options. It keeps the role and the settings, and starts the server if it has stopped. Restart a connected computer with `systemctl --user restart mergeyard-connect`.

The installer never interrupts work. If the server or a connected computer is still running, it continues with its own files, and the installer says how to change to the new version. `systemctl --user stop mergeyard` also waits for active jobs. When the server's machine shuts down, they stop at once and later start again from the beginning of their step.

If something does not start, see `journalctl --user -u mergeyard` or `-u mergeyard-connect`.
