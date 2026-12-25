// Signs in to the configured mail server and signs out again. Sends nothing and prints no credentials.
import dotenv from "dotenv";
import { checkTransport } from "../utils/mailTransport.js";

dotenv.config({ quiet: true });
const result = await checkTransport();
console.log(result.message);
if (!result.ok) process.exitCode = 1;
