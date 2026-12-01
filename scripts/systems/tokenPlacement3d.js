import { Token3D } from "../entities/token3d.js";

function noop() {}

export function registerTokenPlacement3D() {
    libWrapper.register("levels-3d-preview", "foundry.canvas.layers.TokenLayer.prototype.placeTokens", placeTokens, "MIXED");
}

async function placeTokens(wrapped, ...args) {
    const L = game.Levels3DPreview;
    if (!L?._active) return wrapped(...args);
    const pointer = canvas.app.renderer.events.pointer;
    const element = L.renderer.domElement;
    const originalOn = canvas.stage.on;
    const ghosts = new Map();
    const toRemove = [];
    let rightPress = null;

    const removeGhost = (preview) => {
        ghosts.get(preview)?.destroy();
        ghosts.delete(preview);
    };

    const spawnGhost = (preview) => {
        const token3d = new Token3D(preview, L);
        token3d.drawName = token3d.drawBars = token3d.forceDrawBars = noop;
        ghosts.set(preview, token3d);
        token3d.load().then(
            () => {
                if (token3d._destroyed) return;
                if (ghosts.get(preview) !== token3d) return token3d.destroy();
                token3d.mesh.traverse((object) => (object.raycast = noop));
                L.scene.add(token3d.mesh);
                token3d.setPosition(true);
            },
            (error) => console.error("3D Canvas | Error loading token placement preview", error),
        );
    };

    const sync = () => {
        const context = canvas.tokens._placementContext;
        if (!context) return;
        const current = context.previews[context.index];
        const surface = pointer.getLocalPosition(canvas.stage)?.z;
        if (current && !current.destroyed && Number.isFinite(surface) && current.document._source.elevation !== surface) {
            current.document.updateSource({ elevation: surface });
            current.renderFlags.set({ refreshElevation: true });
        }
        for (const preview of context.previews) {
            const shown = !preview.destroyed && (preview === current || context.placed.includes(preview.document));
            if (!shown) {
                if (ghosts.has(preview)) removeGhost(preview);
                continue;
            }
            const ghost = ghosts.get(preview);
            if (!ghost) spawnGhost(preview);
            else if (ghost.mesh?.parent) ghost.setPosition(true);
        }
    };

    canvas.stage.on = (eventName, handler) => {
        const listener = (event) => {
            const getLocalPosition = (object) => pointer.getLocalPosition(object) ?? { x: 0, y: 0, z: 0 };
            event.getLocalPosition = getLocalPosition;
            event.data = { getLocalPosition };
            handler(event);
            sync();
        };
        const listen = (type, callback) => {
            element.addEventListener(type, callback);
            toRemove.push([type, callback]);
        };
        if (eventName === "pointermove") return listen("mousemove", listener);
        if (eventName !== "pointerdown") return listen(eventName, listener);
        listen(eventName, (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            listener(event);
        });
        listen("mousedown", (event) => {
            if (event.button === 2) rightPress = { x: event.clientX, y: event.clientY, camera: L.camera.position.clone() };
        });
        listen("mouseup", (event) => {
            const press = rightPress;
            if (event.button !== 2 || !press) return;
            rightPress = null;
            const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5 || press.camera.distanceTo(L.camera.position) > 0.01;
            if (!moved) listener(event);
        });
    };

    try {
        const result = wrapped(...args);
        canvas.stage.on = originalOn;
        return await result;
    } finally {
        canvas.stage.on = originalOn;
        for (const [type, callback] of toRemove) element.removeEventListener(type, callback);
        for (const preview of [...ghosts.keys()]) removeGhost(preview);
    }
}
