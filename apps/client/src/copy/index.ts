// src/copy/index.ts -- the words the interface shows, in one place.
//
// The app is named by its brand pack in every sentence a user reads, and no vendor or
// protocol name reaches the screen: the server keeps its name in code and in
// the README, and this file is where the screen's own words live.
//
// THE WORDS: conversation, channel, thread, reply, agent,
// space, connector. What the app does not say to a person: workspace, server,
// coordination, fleet, dev host, plumbing, and pod (bar the one allow-listed
// sentence that says where an agent lives). `copy.test.ts` reads every string
// here and fails on one of them. A sentence is short, a button is a verb.
//
// One file for each part of the app; everything is imported from here.

export * from "./app.ts";
export * from "./chat.ts";
export * from "./connectors.ts";
export * from "./errors.ts";
