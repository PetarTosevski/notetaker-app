import { FakeSttEngine } from "../src/index.js";
import { describeSttEngineContract, silence } from "../src/testing/index.js";

describeSttEngineContract("fake", {
  makeEngine: () =>
    new FakeSttEngine([
      { text: "Welcome back, everyone.", startMs: 200, endMs: 1500, speaker: "GM" },
      { text: "Last time you reached the gate.", startMs: 1600, endMs: 3000, speaker: "GM" },
      { channel: "system", text: "I roll for initiative.", startMs: 500, endMs: 1800 },
    ]),
  speech: [...silence(3200), ...silence(2000, { channel: "system" })],
});
