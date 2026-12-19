import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { desk } from "./desk.ts";

export async function pairedDesk(t: TestContext) {
  const { home, terminal, login, client, observed } = await desk(t);
  const one = terminal("one", true), two = terminal("two");
  await login();
  const phone = await client(true);
  await phone.getByText("Open", { exact: true }).click();
  await phone.locator("#code").waitFor();
  await one.wait(/model\.ts/);
  await one.enter("/remote pair");
  await one.wait(/Local phone label/);
  await one.enter("My phone");
  const code = (await one.wait(/Or enter: ([A-F0-9-]{39})/))[1];
  await phone.locator("#code").fill(code);
  await phone.getByText("Pair phone").click();
  const pin = await phone.getByText(/Enter \d{8}/).textContent();
  await one.enter(pin!.match(/\d{8}/)![0]);
  await phone.getByText(/No shared terminals/).waitFor();
  for (const [terminal, name] of [[one, "First desk"], [two, "Second desk"]] as const) {
    await terminal.enter(`/name ${name}`);
    await terminal.enter("/remote share");
    await terminal.wait(/Shared with paired phones/);
    await phone.getByText(name).waitFor();
  }
  await phone.getByText("First desk").click();
  await phone.getByText("No messages yet.").waitFor();
  const control = async (terminal: typeof one) => {
    await terminal.enter("/remote control");
    await terminal.wait(/Allow control of this terminal/);
    await terminal.enter("");
    await terminal.wait(/12 hours/);
    await terminal.enter("");
    await terminal.wait(/Control: My phone/);
    await phone.locator("#control").waitFor();
  };
  await control(one);
  const chat = phone.locator("#messages article p");
  const submit = async (text: string, action = "Send prompt") => {
    await phone.getByLabel("Message to Pi").fill(text);
    await phone.getByRole("button", { name: action, exact: true }).click();
  };
  const form = phone.locator("#questions");
  const reconnect = async () => {
    await phone.context().setOffline(true);
    await phone.getByText(/Disconnected/).waitFor();
    assert.equal(await chat.count(), 0);
    assert.equal(await form.locator("input").count(), 0);
    await phone.context().setOffline(false);
    await phone.locator("#conversation").waitFor({ timeout: 10000 });
  };
  async function fill() {
    await form.getByText("Preview", { exact: true }).click();
    await form.getByText("Private preview <img src=x>").waitFor();
    assert.equal(await form.locator("img").count(), 0);
    await form.getByText("Local only").waitFor();
    await form.getByRole("radio", { name: "SQLite" }).check();
    await form.getByRole("checkbox", { name: "Search" }).check();
    await form.getByRole("checkbox", { name: "Export" }).check();
    await form.getByLabel("Custom answer").last().fill("Offline support");
    await form.getByLabel("Question note").first().fill("Local data");
    await form.getByLabel("Global note").fill("Ship soon");
  }
  const results = () => readFileSync(`${home}/results`, "utf8").trim().split("\n").map(line => JSON.parse(JSON.parse(line)[0].text));
  return { home, observed, one, two, phone, chat, control, submit, form, fill, reconnect, results };
}

export const expected = { cancelled: false, globalNote: "Ship soon", answers: [
  { questionIndex: 1, selected: ["SQLite"], notes: "Local data" },
  { questionIndex: 2, selected: ["Export", "Search"], custom: "Offline support" },
] };
