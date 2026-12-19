# Pi tmux images (experimental)

Kitty image passthrough for Pi inside tmux, intended for Ghostty. Local prototype, not published or enabled by default.

## Try it

From this repository, inside Ghostty + tmux:

```sh
tmux set -g allow-passthrough on
PI_IMAGE_PROTOCOL=kitty pi -e ./packages/tmux-images/src/index.ts
```

In that Pi session, run `/tmux-image-test`. Expect a thumbnail with red, green, and blue vertical bars. This command makes no model call and sends no image to a provider. `/tmux-image-test clear` removes the test widget.

Then paste an image as usual. Check the thumbnail, resize the terminal, scroll, switch panes, and return. Test both regular and fullscreen Pi modes. Compare with the same Pi session type without `-e`.

If the test shows fallback text, check Pi's image display options. If it leaves blank space, check that the active tmux session has `allow-passthrough on` and its outer terminal supports Kitty graphics.

Exit the test Pi session to remove the patch. No Pi installation files or user config files are changed by this extension. The tmux command above changes the live server option; restore its previous value if needed.

## Limits

- Requires TUI mode, a `TMUX` environment variable, and Pi's effective image protocol set to `kitty`.
- Wraps Kitty graphics commands at `ProcessTerminal.write`, after Pi's internal image layout. It tracks Pi's logical cursor and places each image at the outer terminal coordinates, with the pane offset and top status rows. Cursor save/restore stays inside the passthrough envelope.
- Normal text, cursor commands, and existing passthrough envelopes stay unchanged. Pane geometry comes from the local tmux server; refreshes are limited to four per second while image output or resize occurs.
- Handles image commands split across terminal writes. Unexpected commands above 64 KiB pass through unchanged; Pi normally uses 4 KiB payload chunks.
- Depends on Pi's runtime classes. Like `pi-code-blocks`, this is a compatibility patch, not a supported renderer hook.
- Supports one tmux layer and one attached client layout. Split-pane offsets and a top status bar have protocol tests through a real tmux server. Nested tmux, scrollback, pane switches, redraw, and reattachment may still cause missing images or artifacts. This does not add native image support to tmux.
- The cursor tracker covers Pi's output, not every terminal escape sequence. The first frame after a pane move can use cached coordinates for up to 250 ms. If tmux cannot supply new coordinates, the last known geometry remains in use.
- Restores the writer at session shutdown. Another extension that intercepts terminal output may conflict.

## Checks

```sh
npm test --workspace @lwlee2608/pi-tmux-images
npm run check --workspace @lwlee2608/pi-tmux-images
```

Automated checks verify the output protocol and extension lifecycle. They do not prove that Ghostty displays the image correctly.
