// The answer watch's wake state: what makes a round read the bot session, and what a round consumes. A wake (a busy
// pulse, a status change, a send due another attempt) is consumed only by a round that read: a round that could not read
// for want of an account, a bindable row or a running worker keeps it and reads once it can, and a round that threw
// keeps it and retries, so one transient error cannot close the gate until the next WeChat message (the missed-answer
// bug). A status move that lands after the round's decision, while it is reading, is kept for the next round: the work
// it names may have started after the read looked. The retry stops holding after `RETRY_LIMIT` failed rounds in a row,
// until the status moves again, so a session that cannot be read never pins its worker awake.

export class WatchGate {
	/** Failed rounds in a row a wake survives before the watch waits for the next status move instead. */
	static readonly RETRY_LIMIT = 20;

	/** The bot session's status moved since the last consumed round. */
	#moved = false;
	/** A move landed after the round's decision (`reading`), while the round was reading: kept for the next round. */
	#during = false;
	/** The previous round saw foreground work: the settle may land a round late. */
	#wasBusy = false;
	/** The previous round's send is due another attempt. */
	#retry = false;
	#failures = 0;

	/** A status value of the bot session changed. */
	moved(): void {
		this.#moved = true;
		this.#during = true;
	}

	/** Whether this round reads: always before the baseline; after it, only while the worker runs and something woke. */
	reading(baseline: boolean, running: boolean, busy: boolean, awaiting: boolean): boolean {
		// The round's decision point: a move from here on landed while it was reading and waits for the next round.
		this.#during = false;
		return !baseline || (running && (busy || this.#wasBusy || awaiting || this.#moved || this.#retry));
	}

	/** The round read (`retrySend`: a send is due another attempt): the wake is consumed, but not a move during the read. */
	read(busy: boolean, retrySend = false): void {
		this.#moved = this.#during;
		this.#during = false;
		this.#wasBusy = busy;
		this.#retry = retrySend;
		this.#failures = 0;
	}

	/** The round did not read (no wake, or the worker stopped): nothing is consumed; a move or a send retry waits. */
	idle(): void {
		// `reading` runs in the same synchronous step as this call, so no move can land in between.
		this.#during = false;
		this.#wasBusy = false;
	}

	/** The round threw: the wake stays and the next round retries; true when the retry limit was reached. */
	failed(): boolean {
		this.#retry = true;
		this.#failures++;
		if (this.#failures < WatchGate.RETRY_LIMIT) return false;
		// Give up on this wake: the status was consumed with it, so nothing holds the worker awake while the session
		// stays quiet; a move that landed during the failing round is a next status change and stays. The next status
		// move opens the gate again.
		this.#moved = this.#during;
		this.#during = false;
		this.#wasBusy = false;
		this.#retry = false;
		this.#failures = 0;
		return true;
	}
}
