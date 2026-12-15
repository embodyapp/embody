---
"@embody/cli": minor
---

`embody preview <view>` renders a declared or generated view against fixture data on a throwaway in-memory database, so a view can be checked without a host, a gateway or an MCP client. `--fixtures <file>` (default `embody.fixtures.json` or `fixtures.json` in the app) maps entities to records that are created through each entity's own `create` action, in order; a record's `$id` names it and later `"@name"` values become its ID. `--format text` (default) prints the view as text, `html` writes a self-contained page with the app's theme, the standard renderer and a hash-pinned CSP (controls are inert and show the call they would make), and `json` prints the view's props. Apps without `views` preview their default entity views.
