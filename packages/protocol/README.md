# @augmentd-labs/canvas-protocol

The Canvas wire contract, client side: the response envelope shape, machine
error codes, `/rest/v2` route builders and websocket (Socket.IO) event names.
No transport implementation lives here — this package is constants, path
builders and predicates with zero dependencies.

The enforcement peer is the server: `canvas-server/src/transports/ResponseObject.js`
produces the envelope this package describes, and `canvas-server/docs/API.md`
is the human-readable reference it was authored from. The server's
`src/transports/api-contract.js` is unrelated fastify plumbing and deliberately
not part of this contract.

## Widget catalog

`WIDGETS` lists every widget type a canvas can hold: title, description, size
on the 12-column grid and a JSON Schema for its `config`. The server validates
canvas writes with `widgetProblems(type, config)` and returns the catalog to
agents; a client registers one renderer per type and takes sizes and default
config (`defaultWidgetConfig`) from here. A new widget type is one entry here
plus a renderer in each client.

## Coverage rule

`routes.js` covers what shipped consumers actually call (currently: the cli via
`@augmentd-labs/canvas-api-client`, plus ping and schema lookups). It is **not** a
transcription of all of API.md — routes are added when a consumer lands, so
every entry is verified by real usage.

Path builders return paths **relative to the API base** (`/rest/v2`); clients
join `baseUrl + API_BASE + path`.

Encoding parity note: builders encode exactly the segments the existing clients
encode (`driver`, `address`, tree names) and pass hierarchical paths (hook
paths, tree paths, schema ids) through raw, because the server routes them via
splats. Do not "fix" this by encoding everything.

## Interactive A2UI surfaces

Read the `a2ui` entry of `canvas_widget_list` for component properties. Put a
flat component list and the initial data model in one widget config. For
example, after resolving two audio documents from the user's Music folder,
replace the sample IDs with those workspace IDs.

```json
{
  "type": "a2ui",
  "config": {
    "components": [
      { "id": "root", "component": "Column", "children": ["top", "cars", "trend"] },
      { "id": "top", "component": "Row", "children": ["weather", "player"] },
      { "id": "weather", "component": "Weather", "label": "Nice", "latitude": 43.7, "longitude": 7.26, "weight": 1 },
      { "id": "player", "component": "MediaPlayer", "documentIds": { "@path": "/playlist" }, "weight": 1 },
      { "id": "cars", "component": "ImageGallery", "documentIds": [103, 104] },
      { "id": "trend", "component": "Chart", "kind": "line", "points": { "@path": "/samples" } }
    ],
    "dataModel": {
      "playlist": [101, 102],
      "samples": [{ "label": "Mon", "value": 18 }, { "label": "Tue", "value": 21 }]
    }
  }
}
```

A `canvas_widget_update` with `config.dataModel` replaces the stored model.
Include the other published keys when updating a series. Canvas applies
only changed top-level keys to the running surface. Leave keys owned by
`DataSource` out of the published model. A source queries the current canvas
and refreshes every minute while visible. Weather sends its coordinates to
Open-Meteo and refreshes every 15 minutes. Maps request OpenStreetMap tiles.

Use `Drawing` with a saved drawing document ID. Read the saved scene using
`document_get`. While the editor is open, `drawing_suggest` broadcasts a batch
of editable shapes. The latest batch replaces any pending suggestion. The
user can insert or dismiss it and chooses when to save.

Use `approval_request` with a workspace, title, optional summary and optional
`ttlMinutes` (default 1440). Put its returned `actionId` in an `Approval`
component. Read the stored answer with `approval_get`. Only a signed-in user
can answer. Questions record an answer without running a command. An existing
pending rule action runs its saved actions when approved.

Use `EmailReply` with an email `documentId` and plain `text`. Canvas resolves
the sender and recipients, and the user edits and sends the reply. Edits
stay on the user's device. A public share hides the entire surface if it
contains an `Approval`, `EmailReply` or `McpApp`, including all bound data.

`McpApp` opens a self-contained HTML document by ID on a user tap. The
sandbox receives `input` as MCP Apps tool arguments. It has no Canvas tool
bridge, account access or external resource loading. Use the native controls
for workspace operations.
