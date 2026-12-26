import { expect, type Page, test } from '@playwright/test';
import { newSession, openBoard, otherPerson } from './helpers';

/**
 * Section 6, extra: "Guided session: an agenda bar for retro, brainstorm or design review: timer, private writing,
 * reveal, AI cluster, voting, AI summary. Private notes must stay out of the shared document until revealed."
 * An editor runs a retro with the owner while a viewer watches; the AI is the demo provider.
 */
const boardText = async (page: Page) => (await page.getByTestId('board-objects').textContent()) ?? '';
/** A note's vote chip, by the start of the note's text (its name: "Vote for “…”" or "Take back your vote for “…”"). */
const chip = (page: Page, text: string) => page.getByRole('button', { name: new RegExp(`for “${text}`) });

test('a retro: private notes, timer, reveal, group with AI, votes within the limit, AI summary, end', async ({
  page,
  browser,
  request,
}) => {
  const session = await newSession(request);
  await openBoard(page, session, session.editor_token);
  const owner = await otherPerson(browser, session, session.owner_token);
  const viewer = await otherPerson(browser, session, session.viewer_token);
  await expect(viewer.page.getByTestId('session-button')).toHaveCount(0); // viewers do not run sessions

  // Start: a retro with one vote each.
  await page.getByTestId('session-button').click();
  const dialog = page.getByTestId('session-dialog');
  await dialog.getByLabel('Votes per person').selectOption('1');
  await dialog.getByTestId('start-retro').click();
  for (const p of [page, owner.page, viewer.page])
    await expect(p.getByTestId('agenda-bar')).toHaveAttribute('data-step', 'write');
  await expect(viewer.page.getByTestId('private-notes')).toHaveCount(0);

  // The timer, by the server's clock, for everyone.
  await page.getByLabel('Start a timer').selectOption('1');
  await expect(viewer.page.getByTestId('session-timer')).toHaveText(/^(1:00|0:5\d)$/);

  // Private writing: each person sees only their own notes; the viewer sees only how many there are.
  const editorNotes = page.getByTestId('private-notes');
  await editorNotes.getByLabel('Actions').check();
  await editorNotes.getByTestId('note-input').fill('Ship smaller pull requests');
  await editorNotes.getByTestId('add-note').click();
  await editorNotes.getByTestId('note-input').fill('Write the release notes earlier');
  await editorNotes.getByTestId('note-input').press('Enter');
  await expect(editorNotes.getByTestId('private-note')).toHaveCount(2);
  const ownerNotes = owner.page.getByTestId('private-notes');
  await ownerNotes.getByTestId('note-input').fill('Pairing helped a lot');
  await ownerNotes.getByTestId('add-note').click();
  await expect(ownerNotes.getByTestId('private-note')).toHaveText(['Pairing helped a lot✕']);
  await expect(viewer.page.getByTestId('notes-count')).toHaveText('3 notes written');
  await expect(owner.page.getByTestId('notes-count')).toHaveText('3 notes written');
  for (const p of [owner.page, viewer.page]) expect(await boardText(p)).not.toContain('Ship smaller');
  expect(await boardText(page)).not.toContain('Pairing');

  // Reveal: everyone gets the notes as stickies, in the retro's columns.
  await page.getByTestId('reveal').click();
  for (const p of [page, owner.page, viewer.page]) {
    await expect(p.getByTestId('agenda-bar')).toHaveAttribute('data-step', 'group');
    await expect(p.getByTestId('board-objects')).toContainText('Ship smaller pull requests');
    await expect(p.getByTestId('board-objects')).toContainText('Pairing helped a lot');
    await expect(p.getByTestId('board-objects')).toContainText('What went well');
  }
  await expect(page.getByTestId('private-notes')).toHaveCount(0);
  await expect(viewer.page.getByTestId('session-timer')).toHaveCount(0); // a new step stops the timer

  // Group with AI (the demo provider, no key set).
  await page.getByTestId('session-group').click();
  await expect(page.getByTestId('ai-panel').getByTestId('ai-job').first()).toHaveAttribute('data-state', 'done');

  // Vote: one vote each; the counts are shared.
  await page.getByRole('button', { name: 'Next: vote' }).click();
  await expect(viewer.page.getByTestId('agenda-bar')).toHaveAttribute('data-step', 'vote');
  await expect(page.getByTestId('votes-left')).toHaveText('1 of 1 votes left');
  await chip(page, 'Ship smaller').click();
  await expect(page.getByTestId('votes-left')).toHaveText('0 of 1 votes left');
  await chip(page, 'Pairing').click(); // over the limit
  await expect(page.getByRole('status').filter({ hasText: 'You have used your vote.' })).toBeVisible();
  await expect(chip(page, 'Pairing')).toHaveAttribute('data-votes', '0');
  await chip(owner.page, 'Ship smaller').click();
  await expect(chip(viewer.page, 'Ship smaller')).toHaveAttribute('data-votes', '2');
  await expect(chip(viewer.page, 'Ship smaller')).toBeDisabled(); // viewers watch
  // Taking a vote back frees it.
  await chip(page, 'Ship smaller').click();
  await chip(page, 'Pairing').click();
  await expect(chip(viewer.page, 'Pairing')).toHaveAttribute('data-votes', '1');
  await expect(chip(viewer.page, 'Ship smaller')).toHaveAttribute('data-votes', '1');

  // Summary with AI: it knows the votes.
  await page.getByRole('button', { name: 'Next: summary' }).click();
  await page.getByTestId('session-summary').click();
  const job = page.getByTestId('ai-panel').getByTestId('ai-job').first();
  await expect(job).toHaveAttribute('data-state', 'done');
  await expect(job).toContainText('Most votes');

  // End: the agenda goes for everyone; the stickies stay.
  await page.getByTestId('end-session').click();
  for (const p of [page, owner.page, viewer.page]) await expect(p.getByTestId('agenda-bar')).toHaveCount(0);
  await expect(viewer.page.getByTestId('board-objects')).toContainText('Ship smaller pull requests');
  await owner.close();
  await viewer.close();
});
