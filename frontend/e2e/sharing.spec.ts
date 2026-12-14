import { test, expect } from './support/fixtures';

test('sharing: owner invites by email as commenter, sees the pending invite and its link, revokes it', async ({ page, api }) => {
  const cohort = await api.createCohort('sharing');
  const email = 'e2e-invitee@example.com';

  await page.goto(`/cohorts/${cohort.id}`);
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: /Share/ });
  await expect(dlg.getByText('Invite colleagues by email.', { exact: false })).toBeVisible();

  await dlg.getByLabel('Email').fill(email);
  await dlg.getByLabel('Permission').selectOption({ label: 'Can comment' });
  await dlg.getByRole('button', { name: 'Invite', exact: true }).click();

  // The one-time invite link is shown right away, ready to copy.
  const link = dlg.getByLabel(`Invite link for ${email}`);
  await expect(link).toBeVisible();
  await expect(link).toHaveValue(/^https?:\/\//);
  await expect(dlg.getByRole('button', { name: 'Copy link' })).toBeVisible();
  await expect(dlg.getByText('Send this link yourself.', { exact: false })).toBeVisible();

  // The invite is listed as pending with its role.
  await expect(dlg.getByText(email, { exact: true }).first()).toBeVisible();
  await expect(dlg.getByText(/Invited .* · Can comment/)).toBeVisible();
  expect(await api.get<any[]>(`/cohorts/${cohort.id}/invites`)).toHaveLength(1);

  // Revoke it (asks for confirmation).
  await dlg.getByRole('button', { name: `Cancel invite for ${email}` }).click();
  await expect(dlg.getByText('Revoke this invite?')).toBeVisible();
  await dlg.getByRole('button', { name: 'Revoke' }).click();
  await expect(dlg.getByText(/Invited .* · Can comment/)).toHaveCount(0);
  await expect.poll(async () => (await api.get<any[]>(`/cohorts/${cohort.id}/invites`)).length).toBe(0);
});
