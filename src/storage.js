// Where results are kept on disk: every user has their own folder, reports/user-<id>/, holding the folders of their
// runs (Excel, Word, screenshots…) and the saved outcome of each run. Nothing of one user lies in another's folder.
import path from "node:path";

export const REPORTS = path.resolve("reports");
/** The folder of one user's results. Without a user (should not happen) the reports folder itself. */
export const userFolder = userId => Number.isInteger(userId) && userId > 0 ? path.join(REPORTS, `user-${userId}`) : REPORTS;
