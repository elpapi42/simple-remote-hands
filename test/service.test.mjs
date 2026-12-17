import assert from "node:assert/strict";
import { test } from "node:test";
import { launchdLabel, launchdPlist } from "../dist/service/launchd.js";
import { systemdUnit, unitName } from "../dist/service/systemd.js";

const spec = {
  role: "machine",
  description: "Simple Remote Hands machine",
  node: "/opt/my node/bin/node",
  script: "/home/me/lib/simple-remote-hands/dist/cli.js",
  env: { PATH: "/usr/local/bin:/usr/bin", SHELL: "/bin/zsh", ODD: 'a "quoted" 100% $HOME & <tag>' },
};

test("the systemd unit runs the role, restarts it, and keeps odd characters literal", () => {
  const unit = systemdUnit(spec);
  assert.equal(unitName("machine"), "srh-machine.service");
  assert.match(unit, /^ExecStart="\/opt\/my node\/bin\/node" "\/home\/me\/lib\/simple-remote-hands\/dist\/cli\.js" machine run$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.match(unit, /^Environment="PATH=\/usr\/local\/bin:\/usr\/bin"$/m);
  assert.ok(unit.includes('Environment="ODD=a \\"quoted\\" 100%% $$HOME & <tag>"'));
});

test("the launchd agent runs the role at login, keeps it alive, and escapes XML", () => {
  const plist = launchdPlist(spec, "/Users/me/Library/Logs/simple-remote-hands/machine.log");
  assert.equal(launchdLabel("machine"), "com.simple-remote-hands.machine");
  assert.match(plist, /<key>Label<\/key>\s*<string>com\.simple-remote-hands\.machine<\/string>/);
  assert.match(plist, /<array>\s*<string>\/opt\/my node\/bin\/node<\/string>\s*<string>\/home\/me\/lib\/simple-remote-hands\/dist\/cli\.js<\/string>\s*<string>machine<\/string>\s*<string>run<\/string>\s*<\/array>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/usr\/local\/bin:\/usr\/bin<\/string>/);
  assert.ok(plist.includes('<string>a "quoted" 100% $HOME &amp; &lt;tag&gt;</string>'));
  assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>\/Users\/me\/Library\/Logs\/simple-remote-hands\/machine\.log<\/string>/);
});
