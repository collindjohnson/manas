import state from "./state.js.txt" with { type: "text" };
import api from "./api.js.txt" with { type: "text" };
import controls from "./controls.js.txt" with { type: "text" };
import navigation from "./navigation.js.txt" with { type: "text" };
import registry from "./render-registry.js.txt" with { type: "text" };
import storage from "./feature-storage.js.txt" with { type: "text" };
import home from "./feature-home.js.txt" with { type: "text" };
import library from "./feature-library.js.txt" with { type: "text" };
import search from "./feature-search.js.txt" with { type: "text" };
import connections from "./feature-connections.js.txt" with { type: "text" };
import settings from "./feature-settings.js.txt" with { type: "text" };
import activity from "./feature-activity.js.txt" with { type: "text" };
import access from "./feature-access.js.txt" with { type: "text" };
import navigationInit from "./navigation-init.js.txt" with { type: "text" };

export const ownerUiJavascript = [state, api, controls, navigation, registry, storage, home, library, search, connections, settings, activity, access, navigationInit].join("\n");
