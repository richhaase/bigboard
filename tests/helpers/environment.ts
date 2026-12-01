import { register } from "node:module";

register("./png-loader.mjs", import.meta.url);

for (const name of Object.keys(process.env)) {
  if (/^(?:BIGBOARD_|XDG_|GIT_)/.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "false",
  GIT_ALLOW_PROTOCOL: "file:ssh",
});
