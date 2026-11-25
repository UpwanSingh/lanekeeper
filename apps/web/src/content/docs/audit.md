---
title: Audit log
description: A tamper-evident record of what agents did, checked and were told.
availability: Enterprise, in development
---

The audit log isn't available yet. This page describes how it will work.

Lanekeeper will record sessions, checked edits (the decision and the clashes, never the content), claims, clashes,
policy decisions and CI verdicts. Each event includes the hash of the one before it, so any change to the history
breaks the chain; `lk audit verify` checks it. The log can be exported as JSONL or CSV for your SIEM.
