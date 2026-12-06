import type { Segment } from './transcribe.ts';

/** Knowsis Local: the Companion answers on this computer. Knowsis Web: it does not. */
export const COMPANION = 'http://127.0.0.1:8780';

export interface CompanionJob {
  status: string;
  progress: number;
  message: string;
  backend: string | null;
  segments: Segment[];
  title: string | null;
  durationSec: number | null;
}

/** Why the Companion refused: its own words, or the status when the body is not its JSON. */
const refusal = async (response: Response): Promise<unknown> => (await response.json().catch(() => undefined))?.detail ?? response.status;

/** Starts a transcription job and polls it to the end. `said` prefixes the Companion's own words when it fails to start or fails mid-job. */
export async function runCompanionJob(form: FormData, onProgress: (fraction: number, message: string) => void, said = { start: '', fail: '' }): Promise<CompanionJob> {
  const started = await fetch(`${COMPANION}/transcribe`, { method: 'POST', body: form });
  if (!started.ok) throw new Error(`${said.start}${await refusal(started)}`);
  const { id } = (await started.json()) as { id: string };
  for (;;) {
    await new Promise((done) => setTimeout(done, 1000));
    const polled = await fetch(`${COMPANION}/transcribe/${id}`);
    // A Companion that restarted no longer knows the job; without this the poll would wait forever.
    if (!polled.ok) throw new Error(`${said.fail}${await refusal(polled)}`);
    const status = (await polled.json()) as CompanionJob;
    onProgress(status.progress, status.message);
    if (status.status === 'done') return status;
    if (status.status === 'error') throw new Error(`${said.fail}${status.message}`);
  }
}
