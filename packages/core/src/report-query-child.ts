// The child process of a report query (`runReportQuery` in report-query.ts): reads one request from stdin as JSON
// (`{ dbPath, sql, params, maxRows }`), answers once on stdout as JSON (`{ status, body }`), and exits.
import { readReport, type ReportParam } from "./report-query.ts";

const req = JSON.parse(await Bun.stdin.text()) as { dbPath: string; sql: string; params: ReportParam[]; maxRows: number };
process.stdout.write(JSON.stringify(readReport(req.dbPath, req.sql, req.params, req.maxRows)));
