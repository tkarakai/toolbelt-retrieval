// The plugin's entry: src/plugin.ts is the plugin, made a function so tests can run it on the fake host.
import { definePlugin } from "@toolbelt/sdk";
import { retrieval } from "./plugin";

definePlugin(retrieval());
