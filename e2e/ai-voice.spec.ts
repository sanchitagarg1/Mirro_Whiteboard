import { expect, type Page, test } from '@playwright/test';
import { newSession, openBoard, otherPerson } from './helpers';

/**
 * Bonus 2, "Voice to stickies" (section 6): record in the browser (a microphone made in the page), transcribe on the server
 * (the demo provider's labelled sample), split into ideas, preview, then add as stickies; a denied microphone is
 * explained. The ideas are only previewed by the person who recorded them.
 */
/**
 * The microphone the page gets. CI's Linux Chromium could not start its built-in fake device: both tests saw "The
 * microphone could not be started" there, while they passed with Edge on Windows. So the page makes its own: a tone
 * through WebAudio, recorded by the browser's real MediaRecorder. Denied, it rejects the way browsers do, with a
 * NotAllowedError.
 */
const microphone = (page: Page, allowed: boolean) =>
  page.addInitScript((allow) => {
    navigator.mediaDevices.getUserMedia = async () => {
      if (!allow) throw new DOMException('Permission denied', 'NotAllowedError');
      const audio = new AudioContext();
      const tone = audio.createOscillator();
      const output = audio.createMediaStreamDestination();
      tone.connect(output);
      tone.start();
      // Kept reachable, and handed over only once the graph is rendering: a stream from a graph that had not started
      // yet (its clock still at 0) recorded nothing in one run of three.
      Object.assign(window, { testMicrophone: { audio, tone, output } });
      await audio.resume();
      const asked = performance.now();
      while (audio.currentTime === 0 && performance.now() - asked < 3_000)
        await new Promise((resolve) => setTimeout(resolve, 20));
      return output.stream;
    };
  }, allowed);

const stickyTexts = (page: Page) =>
  page
    .getByTestId('board-objects')
    .evaluate((list) => [...list.querySelectorAll('li[data-type="sticky"]')].map((li) => li.textContent ?? '').sort());

test('record, preview and edit the ideas, add them as stickies for everyone; Ctrl+Z removes them', async ({
  browser,
  request,
}) => {
  const session = await newSession(request);
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  await microphone(page, true);
  const canvas = await openBoard(page, session, session.editor_token);
  const viewer = await otherPerson(browser, session, session.viewer_token);

  await page.getByTestId('ai-button').click();
  await page.getByTestId('ai-tab-voice').click();
  await page.getByTestId('voice-record').click();
  await expect(page.getByTestId('voice-clock')).toHaveText('0:01 / 1:00', { timeout: 5_000 });
  await page.getByTestId('voice-stop').click();

  const job = page.getByTestId('ai-job').first();
  await expect(job).toHaveAttribute('data-state', 'done');
  await expect(job).toContainText('4 ideas to review');
  const preview = job.getByTestId('voice-preview');
  await expect(preview.getByTestId('voice-idea')).toHaveCount(4);
  await expect(preview.getByTestId('voice-idea').first()).toHaveValue('Add a dark mode for late-night users');
  await preview.locator('summary').click();
  await expect(preview).toContainText('Demo AI, no key set: this is a sample transcript, not your recording.');

  // Edit one idea, leave one out, add the rest.
  await preview.getByTestId('voice-idea').first().fill('Dark mode for night owls');
  await preview.getByRole('checkbox', { name: 'Add idea 4' }).uncheck();
  await preview.getByTestId('voice-add').click();
  await expect(preview).toContainText('Added 3 stickies.');
  const expected = [
    'Dark mode for night owls',
    'Run a short survey with ten customers next week',
    'The checkout is too slow on mobile',
  ];
  await expect.poll(() => stickyTexts(viewer.page)).toEqual(expected);

  // The viewer sees the job but no preview: the ideas belong to the person who spoke them.
  await viewer.page.getByTestId('ai-button').click();
  await expect(viewer.page.getByTestId('ai-job').first()).toContainText('Voice to stickies');
  await expect(viewer.page.getByTestId('voice-preview')).toHaveCount(0);

  // Adding them was one step of the editor's own: Ctrl+Z removes all three.
  await canvas.focus();
  await page.keyboard.press('Control+z');
  await expect.poll(() => stickyTexts(viewer.page)).toEqual([]);
  await context.close();
  await viewer.close();
});

test('a denied microphone is explained, with what to do', async ({ browser, request }) => {
  const session = await newSession(request);
  const context = await browser.newContext({ permissions: [] });
  const page = await context.newPage();
  await microphone(page, false);
  await openBoard(page, session, session.editor_token);
  await page.getByTestId('ai-button').click();
  await page.getByTestId('ai-tab-voice').click();
  await page.getByTestId('voice-record').click();
  await expect(page.getByTestId('voice-problem')).toHaveText(
    'Microphone access was blocked. Allow the microphone for this site (the icon at the left of the address bar), then try again.',
  );
  await expect(page.getByTestId('voice-record')).toBeEnabled(); // they can try again
  await context.close();
});
