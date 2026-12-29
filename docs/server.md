# Run a server on Linux

A server coordinates the work of a team. It needs a Linux machine with systemd and glibc 2.35 or later, a regular user, a network connection and a small disk. It needs no screen. Unpack the archive as described in the [install page](install.md#linux).

## Install

```sh
./install.sh --server https://mergeyard.example.com
```

The service then also runs while nobody is signed in to the machine. If the installer may not allow that itself, it shows the one command that needs `sudo`. At the end it shows a one-time code for the first sign-in. `mergeyard pair` creates another one. It grants administrator access. For everybody else, set up [company sign-in](#company-sign-in), or invite viewers under **Members**.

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

## Company sign-in

People can sign in with the account that they have at work. This works with every service that offers OpenID Connect, such as Microsoft Entra ID, Google Workspace, Okta or Keycloak. The server must have an HTTPS address of its own, but it need not be reachable from the internet: the browser has to reach both, and the server has to reach the sign-in service.

1. Open **Members → Company sign-in** and choose **Set up**. Copy the redirect address.
2. In the sign-in service, register a web application with this redirect address, the authorization code flow and a client secret. It needs the scopes `openid` and `profile` only. In some organizations an administrator has to approve the application.
3. Enter the issuer address, the client ID and the secret, and choose **Save and check**. In Entra ID the issuer is `https://login.microsoftonline.com/TENANT-ID/v2.0`.
4. People choose **Sign in with company account** on the first page. Whoever is new sees that they have to wait, and appears under **Members → People**.
5. Choose **Viewer** with one or more projects, or **Administrator**, and then **Give access**. The person signs in again.

| What happens                                   | What it means for access                                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| You change the projects of a viewer            | It counts at once                                                                                        |
| You change a role or choose **Remove**         | The person is signed out at once                                                                         |
| The account is disabled at the sign-in service | No new sign-in. An open session lasts up to 12 hours, so also choose **Remove** if it has to end at once |
| You enter another issuer or client ID          | Everyone has to be given access again                                                                    |
| You enter a new secret                         | Nothing changes for the people. Do this before the old one expires                                       |
| You choose **Turn off**                        | Everyone who used it is signed out. The same settings bring their access back                            |

MergeYard knows people by the ID that the sign-in service gives them, not by their e-mail address. Names can be alike, so compare the account under the name before you give access. If the service sends no account name, the person sees the same ID there as you do. The client secret is stored in an owner-only file and is not part of backups. `mergeyard pair` always works, also when the sign-in service does not.

## Where jobs run

Jobs run on the server itself, with [all rights of the user](computers.md#agents-have-full-access) who installed it. Install it as a separate user if that is too much. Git and Claude Code or Codex must be installed there, and that user [signs in](computers.md#install-and-sign-in-the-agent) once with `claude` or `codex login`.

You can also [connect other computers](computers.md). With more than one, choose the computer in each project's settings. If jobs should run only on connected computers, install with `--no-local`. A server that was installed before keeps what it did, and `--local` lets it run jobs as well.

## Try it without a domain

To try a server without a domain, leave out the address. Run `ssh -N -L 8480:127.0.0.1:8480 user@server` on your computer and open http://127.0.0.1:8480. Other computers cannot be connected this way.

## Settings

The settings are in `~/.config/mergeyard/server.env`: `MERGEYARD_ORIGIN` is the address, `MERGEYARD_LOCAL` is `1` if jobs run on this machine and `0` if not, and `MERGEYARD_PORT` replaces port 8480. They apply after a restart of the service. The data is in `~/.local/share/mergeyard`.

## Update

Install the same version on the server and on every connected computer. Choose **Stop after active jobs** in Health first. Then run `./install.sh` from the new archive on each machine, without options. It keeps the role and the settings, and starts the server if it has stopped. Restart a connected computer with `systemctl --user restart mergeyard-connect`.

The installer never interrupts work. If the server or a connected computer is still running, it continues with its own files, and the installer says how to change to the new version. `systemctl --user stop mergeyard` also waits for active jobs. When the server's machine shuts down, they stop at once and later start again from the beginning of their step.

### Automatic updates

```sh
./install.sh --auto-update
```

On a server that is already installed, this changes only the setting. Version 0.1.0-1 cannot update itself yet: install a newer one once with `./install.sh`, and restart the server. The server then looks for a new [release](https://github.com/feritzcan2/mergeyard/releases) every five minutes, and the sidebar shows it at once. It is installed at the first moment when no job is running, no agent is answering and nobody has changed anything on the page for five minutes. **Install now** in the sidebar skips those five minutes, but still waits for work that runs. Queued work continues after it.

Before that, the new version opens a copy of the database. If it cannot, nothing happens to the server. If the new version does not start, the earlier one comes back with its data, and that release is not tried again. Once the new version accepts work, it stays, because it may have sent messages that the earlier data does not know. `journalctl --user -u mergeyard` shows what happened. The database from before the last update is `~/.local/share/mergeyard/update/before.db`. A release that changes the service itself has to be installed with its `./install.sh`, and the sidebar says so.

Whoever can publish a release can run programs on this machine, so automatic updates are off until you choose them. `./install.sh --no-auto-update` turns them off again, at once, and keeps the installed version. To take releases from your own server, set `MERGEYARD_RELEASES` in the settings to the address of a folder with the archive and its `SHA256SUMS`. Connected computers do not update themselves yet. Update them as well when a release changes how they work with the server.

If something does not start, see `journalctl --user -u mergeyard` or `-u mergeyard-connect`.
