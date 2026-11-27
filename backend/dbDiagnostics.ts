type PoolSnapshotSource = {
    connected?: boolean;
    healthy?: boolean;
    size?: number;
    available?: number;
    borrowed?: number;
    pending?: number;
    config?: { requestTimeout?: number; connectionTimeout?: number; pool?: { max?: number } };
};

type DiagnosticOptions = {
    now?: () => number;
    log?: (record: Record<string, unknown>) => void;
};

/** Slow/failing read diagnostics: never serialize credentials or raw SQL error text. */
export async function measureDbRead<T>(
    db: PoolSnapshotSource,
    operation: string,
    read: () => Promise<T>,
    { now = Date.now, log = record => console.error('[DatabaseRead]', record) }: DiagnosticOptions = {}
): Promise<T> {
    const started = now();
    try {
        const value = await read();
        const elapsedMs = Math.max(0, now() - started);
        if (elapsedMs >= 2000) {
            try {
                log({event:'database-read-slow',at:new Date().toISOString(),operation,elapsedMs,
                    pool:{connected:db.connected,healthy:db.healthy,size:db.size,
                        available:db.available,borrowed:db.borrowed,pending:db.pending}});
            } catch {
                // Logging must not turn a successful read into a failed request.
            }
        }
        return value;
    } catch (error) {
        try {
            const failure = error as { name?: string; code?: string; message?: string };
            const kind = failure?.name === 'TimeoutError' ? 'pool-acquire-timeout'
                : failure?.code === 'ETIMEOUT'
                    ? (/failed to cancel request/i.test(failure.message || '') ? 'request-cancel-timeout' : 'request-timeout')
                    : 'query-failure';
            log({
                event: 'database-read-failed',
                at: new Date().toISOString(),
                operation,
                elapsedMs: Math.max(0, now() - started),
                kind,
                code: failure?.code,
                pool: {
                    connected: db.connected,
                    healthy: db.healthy,
                    size: db.size,
                    available: db.available,
                    borrowed: db.borrowed,
                    pending: db.pending,
                    requestTimeoutMs: db.config?.requestTimeout,
                    connectionTimeoutMs: db.config?.connectionTimeout,
                    max: db.config?.pool?.max
                }
            });
        } catch {
            // A diagnostic failure must not mask the original database failure.
        }
        throw error;
    }
}
