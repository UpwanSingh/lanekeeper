---
title: Cost tracking
description: Estimated model cost per session, lane, developer and repository.
availability: Enterprise, in development
---

Cost tracking isn't available yet. This page describes how it will work.

For Claude Code, Lanekeeper will read token usage from the session transcript on your machine when a session ends,
and price it with a published, versioned price table that you can override. Other agents can report usage through
the MCP server. Totals roll up from session to lane, developer and repository, always labeled as estimates.
