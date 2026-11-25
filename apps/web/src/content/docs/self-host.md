---
title: Self-hosting
description: Run the Lanekeeper team server inside your own network.
availability: Enterprise, in development
---

The self-hosted server isn't available yet. This page describes how it will work.

The server will be a single Docker image with the same API and room logic as the hosted service, storing its data
in SQLite on a volume. Daemons connect to it with `lk login --server https://lanekeeper.internal`. Sign-in works
with GitHub (including GitHub Enterprise Server) or OIDC, and the license key is verified offline.
