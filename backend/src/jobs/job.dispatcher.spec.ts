import { jest } from "@jest/globals";
import { JobDispatcher } from "./job.dispatcher.js";

const ENV_KEYS = [
  "GCP_TASKS_PROJECT",
  "GCP_TASKS_LOCATION",
  "GCP_JOBS_QUEUE",
  "GCP_BROWSER_QUEUE",
  "JOBS_WORKER_URL",
  "BROWSER_WORKER_URL",
  "GCP_TASKS_INVOKER_SA"
];

describe("JobDispatcher (Cloud Tasks)", () => {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    jest.useRealTimers();
  });

  function withCloudTasks() {
    process.env.GCP_TASKS_PROJECT = "cozy-d714";
    process.env.GCP_TASKS_LOCATION = "asia-southeast1";
    process.env.GCP_JOBS_QUEUE = "cozy-jobs";
    process.env.GCP_BROWSER_QUEUE = "cozy-browser-jobs";
    process.env.JOBS_WORKER_URL = "https://cozy-api.run.app";
    process.env.BROWSER_WORKER_URL = "https://cozy-browser.run.app";
    process.env.GCP_TASKS_INVOKER_SA = "cozy-invoker@cozy-d714.iam.gserviceaccount.com";
    const dispatcher = new JobDispatcher();
    const createTask = jest.fn<(req: unknown) => Promise<unknown>>().mockResolvedValue([{}]);
    (dispatcher as unknown as { tasks: unknown }).tasks = { createTask };
    return { dispatcher, createTask };
  }

  it("runs the job in-process when Cloud Tasks is not configured", async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    jest.useFakeTimers();
    const dispatcher = new JobDispatcher();
    const handler = jest.fn<(message: unknown) => Promise<void>>().mockResolvedValue();
    dispatcher.registerLocalHandler(handler);

    await dispatcher.enqueue("hostex.webhooks", { delaySeconds: 3 });
    expect(handler).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(3000);
    expect(handler).toHaveBeenCalledWith({ job: "hostex.webhooks" });
  });

  it("routes browser jobs to cozy-browser-jobs and others to cozy-jobs with OIDC", async () => {
    const { dispatcher, createTask } = withCloudTasks();
    await dispatcher.enqueue("automation.queue");
    await dispatcher.enqueue("aiReview.queue", { delaySeconds: 5 });

    const calls = createTask.mock.calls.map(([req]) => req as { parent: string; task: { httpRequest: { url: string; body: string; oidcToken: { serviceAccountEmail: string; audience: string } }; scheduleTime?: { seconds: number } } });
    expect(calls[0].parent).toBe("projects/cozy-d714/locations/asia-southeast1/queues/cozy-browser-jobs");
    expect(calls[0].task.httpRequest.url).toBe("https://cozy-browser.run.app/internal/jobs");
    expect(Buffer.from(calls[0].task.httpRequest.body, "base64").toString("utf8")).toBe('{"job":"automation.queue"}');
    expect(calls[0].task.httpRequest.oidcToken).toEqual({
      serviceAccountEmail: "cozy-invoker@cozy-d714.iam.gserviceaccount.com",
      audience: "https://cozy-browser.run.app"
    });
    expect(calls[1].parent).toBe("projects/cozy-d714/locations/asia-southeast1/queues/cozy-jobs");
    expect(calls[1].task.scheduleTime?.seconds).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("never throws when Cloud Tasks rejects", async () => {
    const { dispatcher, createTask } = withCloudTasks();
    createTask.mockRejectedValue(new Error("throttled"));
    await expect(dispatcher.enqueue("chat.queue")).resolves.toBeUndefined();
  });

  it("schedules future wake-ups via Cloud Tasks scheduleTime", async () => {
    const { dispatcher, createTask } = withCloudTasks();
    const target = new Date(Date.now() + 3 * 3600_000);
    await dispatcher.wakeAt("hostex.deliveries", target);
    const req = createTask.mock.calls[0]?.[0] as { task: { scheduleTime?: { seconds: number } } };
    expect(req.task.scheduleTime?.seconds).toBeGreaterThanOrEqual(Math.floor(target.getTime() / 1000) - 2);
  });
});
