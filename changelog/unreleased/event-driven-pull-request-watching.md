---
title: Event-driven pull request watching
type: feature
authors:
  - jfroy
created: 2026-11-26T21:22:56.369133Z
---

Watching now follows the pull request through GitHub event subscriptions (`gh event listen`, in public preview) when they are available. A submitted review, a push, a merge or close, or a new merge conflict triggers a check within seconds instead of on the next 30-second poll. While the event stream is attached, the regular checks slow to every 2 minutes; running CI keeps the 30-second checks until GitHub serves check suite events. Accounts without the preview and gh releases without `gh event` keep polling as before.
