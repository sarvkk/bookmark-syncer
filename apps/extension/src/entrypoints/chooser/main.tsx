import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "../popup/App";
import "../popup/popup.css";
import "./chooser.css";

const root = createRoot(document.getElementById("root")!);
root.render(
  <React.StrictMode>
    <App layout="page" />
  </React.StrictMode>,
);
