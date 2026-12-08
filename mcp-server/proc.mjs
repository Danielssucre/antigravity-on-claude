// Utilidad compartida: ejecuta un binario SIN shell (argumentos como arreglo, sin inyeccion),
// con limite de salida y de tiempo. Nunca lanza: siempre resuelve con { code, out, err, timedOut }.
import { spawn } from "node:child_process";

const MAX_PROCESS_OUTPUT = 2 * 1024 * 1024;

export function runProcess(bin, args, { cwd, timeoutMs, env = process.env }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, out: "", err: err.message, timedOut: false });
      return;
    }
    let out = "";
    let err = "";
    let timedOut = false;
    child.stdout.on("data", (d) => {
      if (out.length < MAX_PROCESS_OUTPUT) out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (err.length < MAX_PROCESS_OUTPUT) err += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out, err: e.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, timedOut });
    });
  });
}
