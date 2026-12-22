export interface DashboardReader {
  read(path: string, signal: AbortSignal): Promise<unknown>
}
