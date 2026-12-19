# How the automatic jobs in this repo run

This file tells you what runs automatically in this repo and how to run it on a different machine. Use it if you move a job off GitHub Actions.

The services themselves run on Railway. GitHub Actions runs a health check, builds the viewer's image, and tests each PR (`checks.yml`).

## The viewer's image

| Item | Value |
|---|---|
| Workflow file | `.github/workflows/viewer-image.yml` |
| Starts when | A merge to `main` changes `viewer/`. Also by hand (Actions tab, "Viewer image", Run workflow). A PR that changes `viewer/` builds and tests the image, and does not publish it. |
| Result | `ghcr.io/chadfarrow/msp-podping-viewer:main`, and `:sha-<commit>` for each build |
| Fails when | The build fails, or the image does not start next to an empty Postgres. Then nothing is published. |
| Who uses it | The new server (private repo `chadf-server`), which looks every 2 minutes. Railway does not. |
| Secrets | None. It uses the run's own `GITHUB_TOKEN`. |

The same build on your own machine: `docker build -t msp-podping-viewer viewer`

## The health check

| Item | Value |
|---|---|
| Workflow file | `.github/workflows/viewer-health.yml` |
| Starts when | 2 times each hour, at :17 and :47. Also by hand. |
| Runs | One `curl` to `https://pp.musicsideproject.com/health` |
| Fails when | `/health` answers with an error (for example 503 when the collector falls behind), after 3 retries |
| New server | A second job reads `/health` at the address in the repo secret `VIEWER_NEW_ADDRESS` (for example `http://192.0.2.1`). With no such secret it does nothing. It prints the status code only, because the log is public. |
| Secrets | `VIEWER_NEW_ADDRESS`, only while the new server has no name of its own |

When a scheduled run fails, GitHub sends an email to the person who last changed the schedule. That email is the alert. If you move the check, you must make a different alert.

**Note:** GitHub turns off a schedule after 60 days with no activity in the repo. If the repo is quiet, turn the workflow on again in the Actions tab.

## Run the check locally

These steps are for a Linux server, for example your Ubuntu server.

### 1. The check
```bash
curl --fail-with-body --silent --show-error \
  --max-time 60 --retry 3 --retry-delay 60 --retry-all-errors \
  https://pp.musicsideproject.com/health
```

### 2. An alert
A local timer does not send an email. Add an alert when the check fails. For example, with a systemd service:

```ini
# /etc/systemd/system/pp-health.service
[Unit]
OnFailure=pp-health-alert.service

[Service]
Type=oneshot
ExecStart=/usr/bin/curl --fail-with-body --silent --show-error --max-time 60 --retry 3 --retry-delay 60 --retry-all-errors https://pp.musicsideproject.com/health
```

`OnFailure=` must be in the `[Unit]` section. In `[Service]`, systemd ignores it and no alert is sent.

`pp-health-alert.service` can send a push notice (for example with ntfy) or an email.

### 3. Schedule
```ini
# /etc/systemd/system/pp-health.timer
[Timer]
OnCalendar=*-*-* *:17,47:00
Persistent=true

[Install]
WantedBy=timers.target
```

If you run the check locally, you can keep the GitHub check too. Two checks do no harm.
