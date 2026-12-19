// The database is opened and migrated at module evaluation time. Set the mock
// path before loading any server modules, even when DB_PATH or .env names a real file.
process.env.DB_PATH = ":memory:";
await import("./mockServer.js");

export {};
