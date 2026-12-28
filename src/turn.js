/**
 * A queue: jobs given to it run one after the other. Needed wherever something is looked up and then saved because
 * of it ("no account with this email yet"): two requests at the same moment would both find nothing and both save.
 */
export function queue() {
  let line = Promise.resolve();
  return (job) => {
    const run = line.then(job, job);
    line = run.catch(() => {});
    return run;
  };
}
