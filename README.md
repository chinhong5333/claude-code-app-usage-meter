# Claude Code App Usage Meter

A Claude Code mod that keeps your plan usage limits in view: a one-line band above the prompt showing the **5-hour**, **weekly**, and **Fable weekly** limits.

![Usage band above the prompt](docs/band.png)

## Features

- **Three limits at a glance:** percent used and time until reset, rounded the same way as the app's *Plan usage limits* popover.
- **Clear warnings:** a limit turns orange at 80% and red at 100%.
- **Fits any width:** on narrow windows it drops the bars first, then the reset times, then stacks the limits.
- **Every session:** loads in each new session, and one usage reading is shared across all of them.

![Band states: normal, near a limit, at a limit, no reading](docs/states.png)

<sub>Images show sample values.</sub>

## Install

In Claude Code, run:

```
/plugin install usage-band --marketplace chinhong5333/claude-code-app-usage-meter
```

Answer `y` to add the marketplace, then choose **user** scope.

Requires a Claude subscription (Pro or Max). Tested on Claude Code 2.1.330, desktop app.

## Update

```
claude plugin update usage-band@local-mods
```

Then run `/reload-plugins` in any open session.

## How it works

- **5h and Weekly** arrive with each model reply, at no extra request.
- **Fable** comes from the usage endpoint behind `/usage`. It is rate limited, so the mod reads it at most every 5 minutes across all sessions and backs off after an HTTP 429.
- Requests go through Claude Code's own credential handle. The mod never sees your token.

## License

[MIT](LICENSE)
