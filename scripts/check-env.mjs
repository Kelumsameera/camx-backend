// Lists what is missing in this host's configuration. Prints names and reasons, never values.
import dotenv from "dotenv";
import { deploymentProblems } from "../utils/serverConfig.js";

dotenv.config({ quiet: true });
const problems = deploymentProblems();
if (!problems.length) console.log("Configuration is complete.");
else { console.log(`${problems.length} thing(s) to settle before going live:`); for (const problem of problems) console.log(`- ${problem}`); process.exitCode = 1; }
