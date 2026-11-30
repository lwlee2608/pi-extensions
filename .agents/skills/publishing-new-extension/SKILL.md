---
name: publishing-new-extension
description: Use when publishing a package under packages/ to npm for the first time (the package name is not on npm yet).
user-invocable: true
---

# Publish a New Extension

CI publishes with npm trusted publishing, but npm can add a trusted publisher only to a package that exists. So the user publishes the first version by hand.

## Steps

1. **Check readiness.** Run the package's `check`, `test`, and `npm pack --dry-run`. Make sure the root `README.md` and the root `package.json` `pi.extensions` list it, and that `main` is pushed. Run `npm whoami` too. If it returns `401`, the npm login has expired: include `npm login` before the publish command in step 2.
2. **The user publishes.** Give this command to run in a separate terminal window, outside the agent: `cd packages/<dir> && npm publish --access public --ignore-scripts`. If the publish fails with `404 Not Found - PUT`, the cause is an expired login, not a missing package. Tell the user to run `npm login` and then publish again.
3. **The user adds the trusted publisher** after `npm view <name>` shows the version (allow about 2 minutes). The page is `https://www.npmjs.com/package/<name>/access`, under Trusted Publisher → GitHub Actions: `lwlee2608` / `pi-extensions` / `npm-publish.yml`, no environment.
4. **The agent pushes the tag `<dir>-v<version>`, after the user says yes.** CI skips the publish because the version exists, and it creates the GitHub release. Report the run result.
5. **Warn the user** that the trusted publisher stays "Pending validation" until CI publishes once, and that this has a deadline of about 2 days.

## Never

- **Never run `npm publish` from the agent, and never tell the user to use the `!` prefix.** 2FA needs a TTY or the browser flow, so both fail with `EOTP`.
- **Never put a placeholder in a command for the user** (`<code>`, `123456`, `PUT_REAL_CODE_HERE`). The user pastes it as is. `<code>` also breaks zsh.
- **Never publish a `0.0.0-stage` placeholder.** npm makes that version itself during each publish, so older packages show it in their history. A manual publish gets `403`.
- **Never open the npm settings page before the package exists.** It shows 404.
