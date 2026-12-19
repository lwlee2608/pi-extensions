import { fitsResponse } from '../src/protocol.ts';

const panel = document.querySelector('#questions');
let current;

function element(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function field(parent, label, multiline = false) {
  const row = element('label', label);
  const input = element(multiline ? 'textarea' : 'input');
  input.autocomplete = 'off';
  input.maxLength = 1000;
  row.append(input);
  parent.append(row);
  return input;
}

function question(form, item, index) {
  const group = element('fieldset');
  const heading = `${index + 1}. ${item.header ? item.header + ' · ' : ''}${item.question}`;
  group.append(element('legend', heading), element('small', item.multiSelect ? 'Choose one or more' : 'Choose one'));
  const choices = item.options.map(option => {
    const row = element('label');
    const choice = element('input');
    choice.type = item.multiSelect ? 'checkbox' : 'radio';
    choice.name = `question-${index}`;
    row.append(choice, option.label);
    if (option.description) row.append(element('small', option.description));
    group.append(row);
    if (option.preview) {
      const details = element('details');
      details.append(element('summary', 'Preview'), element('pre', option.preview));
      group.append(details);
    }
    return choice;
  });
  const custom = field(group, 'Custom answer');
  if (!item.multiSelect) {
    custom.oninput = () => { if (custom.value.trim()) choices.forEach(choice => { choice.checked = false; }); };
    choices.forEach(choice => { choice.onchange = () => { custom.value = ''; }; });
  }
  const notes = field(group, 'Question note (optional)', true);
  form.append(group);
  return () => ({
    selected: choices.flatMap((choice, i) => choice.checked ? [i] : []),
    custom: custom.value.trim() || undefined, notes: notes.value.trim() || undefined,
  });
}

export function renderQuestions(view, grant, respond) {
  if (view?.id === current?.id && grant === current?.grant) return;
  panel.replaceChildren();
  panel.hidden = !view;
  current = undefined;
  if (!view) return;
  const form = element('fieldset');
  form.disabled = !grant;
  form.append(element('legend', 'Ask User'));
  const answers = view.questions.map((item, i) => question(form, item, i));
  const global = view.questions.length > 1 && field(form, 'Global note (optional)', true);
  const status = element('p', grant ? '' : 'Read only. Press F6 at the terminal to approve control.');
  status.setAttribute('role', 'status');
  const submit = element('button', 'Submit answers');
  submit.id = 'answer';
  const cancel = element('button', 'Cancel questionnaire');
  submit.onclick = () => {
    const response = { answers: answers.map(read => read()), globalNote: global && global.value.trim() || undefined };
    const missing = response.answers.findIndex(answer => !answer.selected.length && !answer.custom);
    if (missing >= 0) status.textContent = `Answer question ${missing + 1} before submitting.`;
    else if (!fitsResponse(response)) status.textContent = 'Answers too long. Shorten your text or answer at the terminal.';
    else { status.textContent = ''; respond(view.id, response); }
  };
  cancel.onclick = () => respond(view.id, { cancelled: true });
  form.append(status, submit, ' ', cancel);
  panel.append(form);
  current = { id: view.id, grant, form };
}

export function lockQuestions(locked) {
  if (current) current.form.disabled = !current.grant || locked;
}
