import * as THREE from "three";
import { factor } from "../main.js";
import { DiagonalStripesMaterial } from "../shaders/regionMaterial.js";
import { Shape3D } from "./shape3d.js";
import { knownShaders } from "../shaders/ShaderLib.js";
import { ObscureVisionConfig, ObscureVisionRegionBehaviorType } from "../apps/obscureVisionRegionBehavior.js";
import { RegionEffect, THEMES, hitboxMaterial, resolveRegionFx } from "../vfx/region/index.js";
import { getSetting } from "../settings/settingsConfig.js";
import { RegionOutline3D, regionFillMaterial } from "./effects/regionOutline.js";
import { compileForComposer } from "../render/pipeline.js";

export class Region3D extends THREE.Object3D {
    constructor(region, hidden = false) {
        super();
        this.isFog = region.behaviors.some((b) => b.type === "levels-3d-preview.obscureVision" && b.disabled === false);
        this.region = region;
        this.readElevation();
        const extrudeRegion = (region.shapes?.length > 1) || region.restriction.enabled;
        // this.material = new DiagonalStripesMaterial({ color: region.color.css });
        // this.material.side = this.height < 0.01 ? THREE.FrontSide : THREE.DoubleSide;
        this.shaders = knownShaders(this.region?.getFlag("levels-3d-preview", "shaders"));
        this.hasShaders = Object.values(this.shaders).some((v) => v.enabled);
        this.editPreview = !!region.object?.isPreview && canvas.regions?._placementContext?.preview !== region.object;
        this.fx = this.hasShaders || this.editPreview ? null : resolveRegionFx(region, this.isFog);
        if (extrudeRegion) {
            this.drawExtrude(this.hasShaders);
        } else {
            this.drawShapes(this.hasShaders);
        }
        if (!Region3D.isVisible(region)) return;
        if (hidden) return;
        const box = new THREE.Box3().setFromObject(this).getSize(new THREE.Vector3());
        this.bb = {
            height: box.x,
            width: box.z,
            depth: box.y,
        };
        game.Levels3DPreview.shaderHandler.applyShader(this, this, this.shaders);
        if (this.fx) this.effect = new RegionEffect(this, this.fx, { cast: Region3D.fresh.delete(region.id), preview: !!region.object?.isPreview });
        this.addToScene();
    }
    #bottom = 0;
    #height = 0.01;

    readElevation() {
        this.top = Number.isFinite(this.region.elevation.top) ?
            this.region.elevation.top * canvas.scene.dimensions.distancePixels / factor : 0;
        this.bottom = Number.isFinite(this.region.elevation.bottom) ?
            this.region.elevation.bottom * canvas.scene.dimensions.distancePixels / factor : 0;
        this.height = this.top !== this.bottom ? this.top - this.bottom : 0.001;
    }

    translate(anchor) {
        const bottom = this.bottom;
        this.readElevation();
        const offset = new THREE.Vector3((anchor.x - this._anchor.x) / factor, this.bottom - bottom, (anchor.y - this._anchor.y) / factor);
        this._anchor = anchor;
        if (this.outline) this.outline.key = null;
        this.position.add(offset);
        this.effect?.translate(offset);
    }

    get mesh() {
        return this;
    }
    
    set height(value) {
        this.#height = value;
    }

    get height() {
        const alwaysFlat = getSetting("regionsAlwaysFlat");
        if (alwaysFlat) return 0.01;
        return this.#height;
    }

    set bottom(value) {
        this.#bottom = value;
    }

    get bottom() {
        const alwaysFlat = getSetting("regionsAlwaysFlat");
        if (alwaysFlat) return 0;
        return this.#bottom;
    }

    get embeddedName() {
        return "Region";
    }

    get placeable() {
        return this.region?.object ?? null;
    }

    get isOwner() {
        return !!this.region?.isOwner;
    }

    addToScene() {
        game.Levels3DPreview.scene.add(this);
        this.effect?.addToScene();
    }

    refreshState() {
        if (!this.parent) return this.outline?.update(null);
        this.outline ??= new RegionOutline3D();
        this.outline.update(this.region.object);
    }

    _onHoverIn(event) {
        const object = this.placeable;
        if (!object || object.hover || object.isPreview || !ui.controls.tool?.interaction) return;
        object._onHoverIn(event, { hoverOutOthers: true });
    }

    _onHoverOut(event) {
        const object = this.placeable;
        if (object?.hover && !object.destroyed) object._onHoverOut(event);
    }

    destroy(dissolve = false) {
        this.outline?.destroy();
        game.Levels3DPreview.scene.remove(this);
        if (dissolve) this.effect?.dissolve();
        else this.effect?.dispose();
        // Geometries and materials are created per region (see drawShapes/drawExtrude/getShaderMaterial),
        // so they are safe to dispose. Material maps (e.g. the shared BLANK texture) are not disposed.
        this.traverse((child) => {
            child.geometry?.dispose?.();
            if (Array.isArray(child.material)) child.material.forEach((m) => m?.dispose?.());
            else if (!child.material?.userData?.persistent) child.material?.dispose?.();
            child.customDepthMaterial?.dispose?.();
        });
    }

    updateVisibility() {
        for (const shape of this.children) {
            shape.updateVisibility?.();
        }
    }

    testPoint(point) {
        if (this.position.lengthSq() || this.children.some((child) => !child.containsPoint)) {
            if (point.y < this.bottom || point.y > this.bottom + this.height) return false;
            return this.region.polygonTree.testPoint({ x: point.x * factor, y: point.z * factor });
        }
        for (const shape of this.children) {
            if (shape.containsPoint(point)) return true;
        }
        return false;
    }

    applyHitbox() {
        for (const child of this.children) {
            for (const shapeMesh of child.isMesh ? [child] : child.children) {
                shapeMesh.userData.entity3D = this;
                shapeMesh.userData.noIntersect = false;
                shapeMesh.userData.ignoreHover = false;
            }
        }
        this.userData.hitbox = this;
        this.userData.interactive = true;
        this.userData.entity3D = this;
        this.userData.isHitbox = true;
    }

    getShaderMaterial() {
        return new THREE.MeshStandardMaterial({ color: this.region?.color.css ?? 0xffffff, opacity: 0.7, transparent: true });
    }

    get previewMaterial() {
        return this.editPreview ? regionFillMaterial(this.region.color?.css ?? game.user.color.css) : null;
    }

    drawShapes(useStandardMaterial) {
        for (const shape of this.region.shapes) {
            const shape3d = Shape3D.create({ shape, region: this.region, material: useStandardMaterial ? this.getShaderMaterial() : this.previewMaterial });
            if (this.fx && !useStandardMaterial) this.useHitboxMaterial(shape3d);
            this.add(shape3d);
        }
        this.applyHitbox();
    }

    useHitboxMaterial(shape3d) {
        shape3d.traverse((child) => {
            if (!child.isMesh || child.material?.userData?.hitbox) return;
            child.material.dispose();
            child.material = hitboxMaterial(THREE.DoubleSide);
        });
    }

    drawExtrude(useStandardMaterial) {
        const geometry = Shape3D.extrudeGeometry(this.region.polygonTree, { depth: this.height });
        geometry.translate(0, this.bottom, 0);
        const side = this.height <= 0.01 ? THREE.FrontSide : THREE.BackSide;
        const material = useStandardMaterial ? this.getShaderMaterial() : this.fx ? hitboxMaterial(THREE.DoubleSide) : this.previewMaterial ?? new DiagonalStripesMaterial({ color: this.region.color.css, scale: 30 });
        if (!useStandardMaterial && !this.fx && !this.editPreview) material.side = side;
        const mesh = new THREE.Mesh(geometry, material);
        this.add(mesh);
        this.applyHitbox();
    }

    _onClickLeft(e) {
        this.region?.object?._onClickLeft(e);
    }

    _onClickLeft2(e) {
        this.region?.object?._onClickLeft2(e);
    }

    _onClickRight(e) {
        this.region?.object?._onClickRight(e);
    }

    _onClickRight2(e) {
        this.region?.object?._onClickRight2(e);
    }

    static #regions = new Map();

    static fresh = new Set();
    
    static get regions() {
        return Region3D.#regions;
    }

    static handle(region, hidden) {
        if (region.document) region = region.document
        const existing = this.regions.get(region);
        if (!existing) return this.create(region, hidden);
        // refreshRegion fires on hover/control too; skip the (expensive) rebuild when nothing
        // that affects the 3D representation has changed.
        if (existing._signature !== this.getSignature(region, hidden)) return this.update(region, hidden);
        const anchor = this.getAnchor(region);
        if (!foundry.utils.equals(anchor, existing._anchor)) {
            if (!this.canTranslate(region, existing)) return this.update(region, hidden);
            existing.translate(anchor);
        }
        existing.refreshState();
        return existing;
    }

    static canTranslate(region, existing) {
        return !!region.object?.isPreview && !region.shapes.some((shape) => shape.gridBased) && !existing.effect?.edgeMaterial;
    }

    static getAnchor(region) {
        const shape = region.shapes?.[0];
        const { bottom, top } = region.elevation ?? {};
        return { x: shape?.x ?? shape?.points?.[0] ?? 0, y: shape?.y ?? shape?.points?.[1] ?? 0, bottom: Number.isFinite(bottom) && Number.isFinite(top) ? bottom : 0 };
    }

    static relative(data, anchor) {
        if (Array.isArray(data)) return data.map((value) => this.relative(value, anchor));
        if (!data || typeof data !== "object") return data;
        const result = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, this.relative(value, anchor)]));
        if (Number.isFinite(data.x) && Number.isFinite(data.y)) Object.assign(result, { x: data.x - anchor.x, y: data.y - anchor.y });
        if (Array.isArray(data.points)) result.points = data.points.map((value, i) => value - (i % 2 ? anchor.y : anchor.x));
        return result;
    }

    static getSignature(region, hidden) {
        try {
            const { bottom, top } = region.elevation ?? {};
            return JSON.stringify([
                (region.shapes ?? []).map((s) => this.relative(s?.toObject?.() ?? s, this.getAnchor(region))),
                Number.isFinite(bottom) && Number.isFinite(top) ? Math.round((top - bottom) * 1e6) : [bottom, top],
                region.color?.css ?? String(region.color),
                region.getFlag("levels-3d-preview", "shaders") ?? null,
                region.getFlag("levels-3d-preview", "regionFx") ?? null,
                region.name,
                !!region.object?.isPreview,
                region.behaviors?.map((b) => [b.id, b.type, b.disabled]) ?? [],
                region.restriction?.enabled ?? false,
                Region3D.isVisible(region),
                !!hidden,
                getSetting("regionsAlwaysFlat"),
                game.settings.get("levels-3d-preview", "regionShells"),
            ]);
        } catch (e) {
            // If anything can't be serialized, force a rebuild.
            return Symbol("unserializable");
        }
    }

    static isVisible(region) {
        const object = region.object;
        if (!object || object.isVisible) return true;
        const theme = region.getFlag("levels-3d-preview", "regionFx")?.theme;
        if (!THEMES[theme] || theme === "plain" || object.hasPreview || object.isFilteredOut) return false;
        if (region.hidden && !game.user.isGM) return false;
        const V = CONST.REGION_VISIBILITY;
        return region.visibility === V.LAYER || region.visibility === V.LAYER_UNLOCKED;
    }

    static update(region, hidden) {
        const previous = this.regions.get(region);
        const region3d = this.create(region, hidden);
        const parent = game.Levels3DPreview;
        for (const object of [region3d.fx ? null : region3d, region3d.effect]) if (object?.parent) compileForComposer(parent, object, parent.camera, parent.scene);
        previous.destroy();
        return region3d;
    }

    static create(region, hidden) {
        const region3d = new Region3D(region, hidden);
        region3d._signature = this.getSignature(region, hidden);
        region3d._anchor = this.getAnchor(region);
        this.regions.set(region, region3d);
        region3d.refreshState();
        return region3d;
    }

    static destroy(region) {
        if (this.regions.has(region)) {
            this.regions.get(region).destroy(!region.parent?.regions?.has(region.id));
            this.regions.delete(region);
        }
    }

    static clear() {
        this.regions.forEach((region) => region.destroy());
        this.#regions = new Map();
    }

    static updateVisibility() {
        this.regions.forEach((region) => region.updateVisibility());
    }


    static checkInFog(point) {
        for (const [key, region] of Array.from(this.regions)) {
            if (!region.isFog || region.effect?.fog) continue;
            if (region.testPoint(point)) return true;
        }
        return false;
    }

    static async fromPreview(shape3d) {

        const shape = shape3d.shape;

        if (shape3d.tool === "tile") {
            let elevation = shape3d.origin.y * factor / canvas.scene.dimensions.distancePixels + 0.1;
            const width = shape3d.width * factor;
            const height = shape3d.depth * factor;
            const depth = shape3d.height * factor;
            let x = shape3d.origin.x * factor;
            let y = shape3d.origin.z * factor;
            if (width < 0) x += width;
            if (height < 0) y += height;
            if (depth < 0) elevation += depth / (2 * canvas.scene.dimensions.distancePixels);
            else elevation -= depth / (2 * canvas.scene.dimensions.distancePixels);

            const defaults = foundry.applications.sheets.palette.TilePalette.createData;
            const tileData = foundry.utils.mergeObject(defaults, {
                width: Math.abs(width),
                height: Math.abs(height),
                texture: {
                    src: "modules/levels-3d-preview/assets/blank.webp",
                },
                x: x,
                y: y,
                elevation: elevation,
                flags: {
                    "levels-3d-preview": {
                        dynaMesh: "box",
                        autoGround: true,
                        depth: Math.abs(depth),
                    },
                },
            });
            const tiles = await canvas.scene.createEmbeddedDocuments("Tile", [tileData]);
            shape3d.destroy();
            return tiles;
        }

        const selectedRegion = Shape3D.getSelectedRegion();
        if (selectedRegion) {
            const document = await selectedRegion.document.update({
                shapes: [
                    ...selectedRegion.document.shapes,
                    shape
                ]
            });
            shape3d.destroy();
            return document;
        }

        const defaults = foundry.applications.sheets.palette.RegionPalette.createData;
        const document = await canvas.scene.createEmbeddedDocuments("Region", [
            foundry.utils.mergeObject(defaults, {
                name: "3DCanvas",
                color: shape3d.color,
                elevation: {
                    bottom: shape3d.elevationBottom * factor / canvas.scene.dimensions.distancePixels,
                    top: shape3d.elevationTop * factor / canvas.scene.dimensions.distancePixels
                },
                shapes: [shape],
            })
        ])?.[0];

        shape3d.destroy();
        return document;
    }

    static setHooks() {
        Hooks.on("canvasReady", () => canvas.scene?.regions.forEach((region) => region.polygonTree));

        Hooks.on("createRegion", (region) => {
            region.polygonTree;
            if (game.Levels3DPreview?._active) Region3D.fresh.add(region.id);
        });

        Hooks.on("drawRegion", (region) => {
            if (!game.Levels3DPreview?._active || !region.object) return;
            Region3D.handle(region);
        });

        Hooks.on("refreshRegion", (region) => {
            if (!game.Levels3DPreview?._active) return;
            Region3D.handle(region);
        });

        Hooks.on("updateRegion", (region, changes) => {
            region.polygonTree;
            if (!game.Levels3DPreview?._active || !region.object || !(foundry.utils.hasProperty(changes, "flags.levels-3d-preview") || "name" in changes)) return;
            Region3D.handle(region);
        });

        Hooks.on("destroyRegion", (region) => {
            if (!game.Levels3DPreview?._active || game.Levels3DPreview._levelSwitch) return;
            Region3D.destroy(region.document);
        });
    }
}

Hooks.once('init', () => {
    const behaviorKey = "levels-3d-preview.obscureVision";
    Object.assign(CONFIG.RegionBehavior.dataModels, { [behaviorKey]: ObscureVisionRegionBehaviorType });
    Object.assign(CONFIG.RegionBehavior.typeIcons, { [behaviorKey]: "fas fa-eye-slash" });
    foundry.applications.apps.DocumentSheetConfig.registerSheet(RegionBehavior, "levels-3d-preview", ObscureVisionConfig, {
        types: [behaviorKey],
        label: "Obscure Vision",
    });
});