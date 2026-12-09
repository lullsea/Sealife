import { bearer, createE2eApp, type E2eApp } from './e2e-app';

type Habit = { id: number; name: string };
type Completion = { id: number; completedAt: string; periodStart: string };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Asia/Kuala_Lumpur is UTC+8 all year (no DST since 1982), so plain
// arithmetic gives its exact local midnights.
const KL_OFFSET = 8 * HOUR;

// Where the day, week (from Monday) and month containing `iso` start in
// Kuala Lumpur. Worked out here without Postgres, to check its date_trunc.
function klPeriodStarts(iso: string) {
  const local = new Date(Date.parse(iso) + KL_OFFSET); // read with getUTC*
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const midnight = Date.UTC(y, m, local.getUTCDate()) - KL_OFFSET;
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  const at = (ms: number) => new Date(ms).toISOString();
  return {
    day: at(midnight),
    week: at(midnight - daysSinceMonday * DAY),
    month: at(Date.UTC(y, m, 1) - KL_OFFSET),
  };
}

describe('Habits (e2e)', () => {
  let t: E2eApp;
  let alice: Record<string, string>;

  beforeAll(async () => {
    t = await createE2eApp();
  });

  beforeEach(async () => {
    await t.reset();
    await t.signUp(); // alice, user id 1 (RESTART IDENTITY)
    alice = bearer((await t.login()).accessToken);
  });

  afterAll(() => t.app.close());

  async function createHabit(
    name = 'Read',
    frequency?: 'DAILY' | 'WEEKLY' | 'MONTHLY',
  ): Promise<Habit> {
    const res = await t
      .http()
      .post('/api/habits')
      .set(alice)
      .send({ name, frequency })
      .expect(201);
    return res.body as Habit;
  }

  const complete = (id: number, auth = alice) =>
    t.http().post(`/api/habits/${id}/complete`).set(auth);

  async function setTimezone(timezone: string): Promise<void> {
    const res = await t
      .http()
      .put('/api/users/me')
      .set(alice)
      .send({ timezone })
      .expect(200);
    expect(res.body.timezone).toBe(timezone);
  }

  it('GET /habits stays correct through the cache', async () => {
    await t.http().get('/api/habits').set(alice).expect(200, []);
    // The second read is served from Redis, and must look the same.
    await t.http().get('/api/habits').set(alice).expect(200, []);
    expect(await t.redis.get('cache:habits:1')).toBe('[]');

    // Every write deletes the cached copy, so the next read sees it.
    const habit = await createHabit('Read');
    let res = await t.http().get('/api/habits').set(alice).expect(200);
    expect(res.body).toMatchObject([{ id: habit.id, name: 'Read' }]);

    await t
      .http()
      .put(`/api/habits/${habit.id}`)
      .set(alice)
      .send({ name: 'Read more' })
      .expect(200);
    res = await t.http().get('/api/habits').set(alice).expect(200);
    expect(res.body).toMatchObject([{ id: habit.id, name: 'Read more' }]);

    await t.http().delete(`/api/habits/${habit.id}`).set(alice).expect(200);
    await t.http().get('/api/habits').set(alice).expect(200, []);
  });

  it("another user's habit is a 404", async () => {
    const habit = await createHabit();
    await t.signUp('bob@test.com');
    const bob = bearer((await t.login('bob@test.com')).accessToken);

    await t.http().get(`/api/habits/${habit.id}`).set(bob).expect(404);
    await complete(habit.id, bob).expect(404);
  });

  it('a habit can be completed once per period', async () => {
    const habit = await createHabit();

    await complete(habit.id).expect(201);
    await complete(habit.id).expect(409);

    const res = await t
      .http()
      .get(`/api/habits/${habit.id}/completions`)
      .set(alice)
      .expect(200);
    expect(res.body).toHaveLength(1);
  });

  it('simultaneous completions leave exactly one row', async () => {
    const habit = await createHabit();

    const statuses = await Promise.all(
      Array.from({ length: 5 }, () => complete(habit.id).then((r) => r.status)),
    );

    expect(statuses.sort()).toEqual([201, 409, 409, 409, 409]);
    const [{ count }] = await t.dataSource.query(
      `SELECT count(*)::int AS count FROM "HabitCompletion" WHERE "habitId" = $1`,
      [habit.id],
    );
    expect(count).toBe(1);
  });

  it("periods start at midnight in the user's time zone", async () => {
    await setTimezone('Asia/Kuala_Lumpur');
    const cases = [
      ['day', await createHabit('Floss')], // no frequency counts as daily
      ['week', await createHabit('Long run', 'WEEKLY')],
      ['month', await createHabit('Budget', 'MONTHLY')],
    ] as const;

    for (const [unit, habit] of cases) {
      const res = await complete(habit.id).expect(201);
      const { completedAt, periodStart } = res.body as Completion;
      expect(periodStart).toBe(klPeriodStarts(completedAt)[unit]);
    }
  });

  it('a second completion in the same week or month is a 409 that names it', async () => {
    const cases = [
      ['week', await createHabit('Long run', 'WEEKLY')],
      ['month', await createHabit('Budget', 'MONTHLY')],
    ] as const;

    for (const [unit, habit] of cases) {
      await complete(habit.id).expect(201);
      const res = await complete(habit.id).expect(409);
      expect(res.body.message).toContain(unit);
    }
  });

  it('completing a habit works with Redis down', async () => {
    const habit = await createHabit();

    // An outage as the app sees one: every Redis command now fails at once
    // (disableOfflineQueue). Auth falls back to the signature (redis.md §6).
    t.redis.destroy();
    try {
      await complete(habit.id).expect(201);
      await complete(habit.id).expect(409);
    } finally {
      await t.redis.connect();
    }
  });
});
