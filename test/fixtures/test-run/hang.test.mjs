import { test } from "node:test";
import { leave } from "./common.mjs";
test("waits until it is cut", async () => { leave(); await new Promise(() => setInterval(() => {}, 1000)); });
