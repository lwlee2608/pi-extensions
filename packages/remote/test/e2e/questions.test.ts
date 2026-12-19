import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { expected, pairedDesk } from "./questionnaire.ts";

test("Ask User: same Pi result, expiry during a batch, local renewal, race, cancel and optional install", async t => {
  const { home, observed, one, two, phone, form, fill, results, control, submit, reconnect } = await pairedDesk(t);
  const send = WebSocket.prototype.send;
  let race = false, raced = false;
  t.mock.method(WebSocket.prototype, "send", function (this: WebSocket, data: string) {
    observed.push(data);
    const frame = JSON.parse(data);
    if (race && frame.event === "data" && JSON.parse(frame.data).ct) {
      race = false;
      raced = true;
      one.keys("Enter");
    }
    send.call(this, data, {});
  });
  const answer = form.getByText("Submit answers");
  const cancel = form.getByText("Cancel questionnaire");
  async function start() {
    await one.enter("Ask batch");
    await one.wait(/Which database/);
    await answer.waitFor();
    assert.doesNotMatch(await phone.locator("#delivery").innerText(), /Ask User:/);
    await sleep(500);
  }
  async function review() {
    one.keys("n");
    await one.wait(/Question note/);
    await one.enter("Local data");
    one.keys("1", "1", "2", "3");
    await one.wait(/Which features/);
    await one.enter("Offline support");
    one.keys("Enter");
    await one.wait(/Review your answers/);
    one.keys("n");
    await one.wait(/Global note/);
    await one.enter("Ship soon");
    await one.wait(/Ready to submit/);
  }
  async function finished(count: number) {
    await form.waitFor({ state: "hidden" });
    await phone.getByText("Decisions received", { exact: true }).nth(count - 1).waitFor();
    await phone.getByText("Send prompt").waitFor();
    assert.equal(results().length, count);
  }
  await start();
  await review();
  one.keys("Enter");
  await finished(1);
  assert.deepEqual(results(), [expected]);
  await start();
  await answer.click();
  await form.getByText(/Answer question 1/).waitFor();
  await fill();
  writeFileSync(`${home}/advance-clock`, "");
  await answer.click();
  await phone.getByText(/Read only/).first().waitFor();
  assert(await answer.isDisabled() && await cancel.isDisabled());
  await reconnect();
  assert(await answer.isDisabled() && await cancel.isDisabled());
  assert.equal(results().length, 1);
  one.keys("F6");
  await one.wait(/F7 approve/);
  assert.match(one.screen(), /My phone/);
  assert.match(one.screen(), /Pi’s tools/);
  one.keys("F7");
  await phone.getByText(/Control until/).waitFor();
  await fill();
  await answer.click();
  await finished(2);
  assert.deepEqual(results(), [expected, expected]);
  await one.wait(/Export; Search; Offline support/);
  await phone.getByText(/Pi accepted the response/).waitFor();
  await start();
  await reconnect();
  await answer.waitFor();
  assert.doesNotMatch(await phone.locator("#delivery").innerText(), /Ask User:/);
  assert(await answer.isEnabled());
  await review();
  await form.getByRole("radio", { name: "PostgreSQL" }).check();
  await form.getByRole("checkbox", { name: "Search" }).check();
  race = true;
  await answer.click();
  await finished(3);
  assert(raced);
  const third = results()[2];
  assert.deepEqual(third, third.answers[0].selected[0] === "SQLite" ? expected : { cancelled: false, answers: [
    { questionIndex: 1, selected: ["PostgreSQL"] }, { questionIndex: 2, selected: ["Search"] },
  ] });
  await start();
  one.keys("4");
  await one.wait(/Explanation in progress/);
  await cancel.click();
  await form.waitFor({ state: "hidden" });
  await reconnect();
  assert(await form.isHidden());
  assert.equal(results().length, 3, "explanation accounting is still pending");
  writeFileSync(`${home}/release-explanation`, "");
  await finished(4);
  assert.deepEqual(results()[3], { cancelled: true, answers: [] });
  await phone.getByText("Second desk").click();
  await phone.getByText("No messages yet.").waitFor();
  await control(two);
  await submit("Phone without Ask User");
  await two.wait(/Phone without Ask User/);
  await phone.getByText("Beta complete").waitFor();
  assert(!two.screen().includes("Which database"));
  assert(!observed.some(frame => /Private preview|Offline support|Which database|Local data|Ship soon/.test(frame)));
});
