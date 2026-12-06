---
"lanekeeper": patch
---

`lk login` and the other team commands use the hosted team service, https://api.lanekeeper.dev, when no server is chosen and the machine is signed in nowhere. A self-hosted server still takes `--server <url>` or LANEKEEPER_API_URL, and a machine signed in to one server keeps using it.
