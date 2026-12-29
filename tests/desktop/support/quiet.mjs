// Runs in the app that is tested, before its first line. Someone may be working at this computer, so
// nothing may come up there: not a window, and not a question that they would have to click away.
import { app, BrowserWindow, dialog, shell } from "electron";

/** What the app has asked, or told about. */
global.asked = [];
/** What it wanted to open in the browser or in the email app. */
global.opened = [];
/** What the user says, as the number of the button. The first one is 0. */
global.answer = 0;
/** Folder path returned by mocked open-folder dialogs, or null when canceled. */
global.pickedFolder = null;

function note({ message, detail }) {
  global.asked.push(`${message}: ${detail}`);
  console.log(`${message}: ${detail}`);
  // An app that asks again and again may not listen to its test any more
  if (global.asked.length === 100) process.kill(process.pid, "SIGKILL");
  return global.answer;
}
dialog.showMessageBox = async (...input) => ({ response: note(input.at(-1)) });
dialog.showMessageBoxSync = (...input) => note(input.at(-1));
dialog.showErrorBox = (message, detail) => void note({ message, detail }); // Mistakes in the app
dialog.showOpenDialog = async (...input) => {
  const opts = input.at(-1) ?? {};
  note({ message: "Choose folder", detail: opts.message ?? opts.title ?? "" });
  const picked = global.pickedFolder;
  return picked ? { canceled: false, filePaths: [picked] } : { canceled: true, filePaths: [] };
};
dialog.showOpenDialogSync = (...input) => {
  const opts = input.at(-1) ?? {};
  note({ message: "Choose folder", detail: opts.message ?? opts.title ?? "" });
  return global.pickedFolder ? [global.pickedFolder] : undefined;
};
shell.openExternal = async (address) => void global.opened.push(address);
app.on("session-created", (session) => {
  session.on("will-download", (event) => event.preventDefault()); // Or it asks where to save it
});

// Nobody uses GitHub's computers, so windows can be as visible there as they usually are
if (process.env.GITHUB_ACTIONS !== "true") {
  app.focus = () => {};
  BrowserWindow.prototype.show = function () {
    this.setOpacity(0);
    this.setIgnoreMouseEvents(true);
    this.showInactive();
  };
}

// The app ends with the test, whatever ends that
const test = process.ppid;
setInterval(() => {
  if (process.ppid !== test) app.exit();
}, 500);

await import("./main.js");
