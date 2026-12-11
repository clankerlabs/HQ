#!/usr/bin/env node
// hq: the one command of CLANKER.NET (src/hq.mjs routes; `hq help` lists the verbs). Node >= 22.
import { main } from "../src/hq.mjs";

process.exitCode = await main();
