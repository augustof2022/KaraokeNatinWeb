// Pages deployment fills this with the public TURN credential-service URL.
// Long-lived TURN API keys must never be placed in browser code.
window.KN_TURN_ENDPOINT = window.KN_TURN_ENDPOINT || "";
// The Pages workflow inserts the verified WebSocket origin during deployment.
window.KN_ROOM_ENDPOINT = window.KN_ROOM_ENDPOINT || "";
