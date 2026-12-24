import { expect, test } from '@playwright/test';
import { newSession, openBoard } from './helpers';

/** Accounts in the browser (P3): sign up, stay signed in, log out, log in; links still beat the sign-in. */

const email = () => `e2e.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`;

test('sign up, stay signed in after a reload, log out, and log in again', async ({ page }) => {
  const address = email();
  await page.goto('/');
  await page.getByRole('link', { name: 'Create an account' }).click();
  await page.getByLabel('Your name').fill('Rui Costa');
  await page.getByLabel('Email').fill(`  ${address.toUpperCase()} `); // trimmed and lower-cased by the server
  await page.getByLabel('Password').fill('a good long password');
  await page.getByRole('button', { name: 'Create account' }).click();

  const signedIn = page.getByRole('region', { name: 'Signed in' });
  await expect(signedIn).toContainText('Rui Costa');
  await expect(signedIn).toContainText(address);
  // The session cookie is HttpOnly: page scripts cannot see it.
  expect(await page.evaluate(() => document.cookie)).not.toContain('mirro_session');

  await page.reload();
  await expect(signedIn).toContainText('Rui Costa');

  await signedIn.getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByRole('link', { name: 'Log in' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('link', { name: 'Log in' })).toBeVisible();

  await page.getByRole('link', { name: 'Log in' }).click();
  await page.getByLabel('Email').fill(address);
  await page.getByLabel('Password').fill('not the password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('alert')).toHaveText('Wrong email or password.');
  await page.getByLabel('Password').fill('a good long password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(signedIn).toContainText('Rui Costa');
});

test('a second sign-up with the same email is refused with a clear message', async ({ page, request }) => {
  const address = email();
  await request.post('/api/auth/signup', { data: { email: address, password: 'long enough', name: 'First' } });
  await page.goto('/signup');
  await page.getByLabel('Your name').fill('Second');
  await page.getByLabel('Email').fill(address);
  await page.getByLabel('Password').fill('long enough too');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('alert')).toContainText('already exists');
});

test('a board link opened in a signed-in browser keeps the link’s identity (the link beats the sign-in)', async ({
  page,
  request,
}) => {
  await page.goto('/signup');
  await page.getByLabel('Your name').fill('Signed In Person');
  await page.getByLabel('Email').fill(email());
  await page.getByLabel('Password').fill('long enough');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('region', { name: 'Signed in' })).toBeVisible();

  const session = await newSession(request);
  await openBoard(page, session, session.editor_token);
  await expect(page.getByText('Eval editor')).toBeVisible();
  await expect(page.getByText('Signed In Person')).toHaveCount(0);
});
