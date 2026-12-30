import * as THREE from "three";
import { prepareSkinnedPicking } from "../three/skinnedPicking.js";
import { factor, MODULE_ID } from "../main.js";
import { Light3D } from "./light3d.js";
import { TokenAnimationHandler } from "../handlers/tokenAnimationHandler.js";
import { computeBoundsTree, disposeBoundsTree } from "three-mesh-bvh";
import { acceleratedRaycast } from "../three/acceleratedRaycast.js";
import { heightHighlightShaderMaterial, radialGradientShaderMaterial } from "../shaders/shaderMaterials.js";
import { drawEffectIcons, disposeEffectIcons } from "./effects/effectIcons.js";
import { RangeRingEffect } from "./effects/rangeRing.js";
import { imageTo3d } from "../helpers/imageTo3D.js";
import { buildMedallion, faceMedallion, isMedallionToken, medallionProneTarget } from "./tokenMedallion.js";
import * as coords3d from "../helpers/coords3d.js";
import { meshesToSingleMesh } from "../helpers/geometryUtils.js";
import { syncCombatHighlight, drawTargetChevrons } from "./effects/tokenMarkers.js";
import { createTargetReticule, fitTargetReticule } from "./effects/targetReticule.js";
import { noVisionModeUniform, selfLitUniform } from "../systems/Fog.js";
import { MIST_RENDER_ORDER } from "../systems/fogMist.js";
import { cappedEyeHeight } from "../systems/sightCeiling.js";
import { getQuality } from "../vfx/quality.js";
export function resetSkinnedBounds(root, updateWorld = true) {
    if (!root) return;
    let skinned = false;
    root.traverse((child) => {
        if (!child.isSkinnedMesh) return;
        skinned = true;
        child.boundingBox = null;
        child.boundingSphere = null;
    });
    if (skinned && updateWorld) root.updateMatrixWorld(true);
}

const _skinBox = new THREE.Box3();
const _skinInverse = new THREE.Matrix4();
const _skinSize = new THREE.Vector3();

export function fitSkinnedBounds(token3d) {
    const model = token3d?.model;
    if (!model || !token3d.mesh) return;
    const skinned = [];
    model.traverse((child) => {
        if (child.isSkinnedMesh) skinned.push(child);
    });
    if (!skinned.length) return;
    token3d.mesh.updateMatrixWorld(true);
    const toRoot = skinned.map((mesh) => {
        const matrix = new THREE.Matrix4();
        for (let node = mesh; node && node !== model.parent; node = node.parent) {
            node.updateMatrix();
            matrix.premultiply(node.matrix);
        }
        return matrix;
    });
    _skinBox.makeEmpty();
    skinned.forEach((mesh, i) => {
        mesh.computeBoundingBox();
        _skinBox.union(mesh.boundingBox.clone().applyMatrix4(toRoot[i]));
    });
    if (_skinBox.isEmpty()) return;
    _skinBox.expandByScalar(Math.max(..._skinBox.getSize(_skinSize).toArray()) * 0.5);
    skinned.forEach((mesh, i) => {
        mesh.boundingBox = _skinBox.clone().applyMatrix4(_skinInverse.copy(toRoot[i]).invert());
        mesh.boundingSphere = mesh.boundingBox.getBoundingSphere(new THREE.Sphere());
    });
}

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const BASE_LIFT_UNITS = 0.2;
const heightHighlightMaterialCache = {};
const diamondGeometry = new THREE.OctahedronGeometry(0.01, 0);


const coinBorderMaterialCache = {};

const pendingLoads = new Map();

const awaitingDraw = new Set();

const DOCUMENT_RENDER_FLAGS = {
    width: ["redraw"],
    height: ["redraw"],
    actorId: ["redraw"],
    actorLink: ["redraw"],
    delta: ["refreshEffects"],
    hidden: ["refreshEffects", "refreshParticles"],
};

const MODULE_FLAG_RENDER_FLAGS = {
    wasFreeMode: [],
    scale: ["refreshScale"],
    animIndex: ["refreshAnimation"],
    animSpeed: ["refreshAnimation"],
    auraRange: ["refreshAura"],
    auraColor: ["refreshAura"],
    ParticleType: ["refreshParticles"],
    ParticleSprite: ["refreshParticles"],
    ParticleScale: ["refreshParticles"],
    ParticleColor: ["refreshParticles"],
    ParticleColor2: ["refreshParticles"],
    ParticleIntensity: ["refreshParticles"],
    ParticleRadius: ["refreshParticles"],
    ParticlePosition: ["refreshParticles"],
    enableParticleHidden: ["refreshParticles"],
};

export class Token3D extends foundry.canvas.interaction.RenderFlagsMixin() {
    static RENDER_FLAGS = {
        redraw: {},
        refresh: { propagate: ["refreshPosition", "refreshNameplate", "refreshBars", "refreshEffects", "refreshBorder", "refreshTarget", "refreshLight", "refreshAnimation", "refreshAura", "refreshParticles"], alias: true },
        refreshPosition: {},
        refreshNameplate: {},
        refreshBars: {},
        refreshEffects: {},
        refreshBorder: {},
        refreshTarget: {},
        refreshLight: {},
        refreshAnimation: {},
        refreshAura: {},
        refreshParticles: {},
        refreshScale: {},
    };

    static RENDER_FLAG_PRIORITY = "PERCEPTION";

    static getUpdateRenderFlags(changed) {
        const flags = {};
        const add = (names) => names.forEach((name) => (flags[name] = true));
        for (const [key, names] of Object.entries(DOCUMENT_RENDER_FLAGS)) if (key in changed) add(names);
        if (changed.texture && "src" in changed.texture) flags.redraw = true;
        if ("ring" in changed) flags.redraw = true;
        if ("light" in changed && !foundry.utils.isEmpty(changed.light)) flags.refreshLight = true;
        for (const [scope, value] of Object.entries(changed.flags ?? {})) {
            if (scope !== MODULE_ID) {
                if (scope.includes(MODULE_ID)) flags.redraw = true;
                continue;
            }
            if (foundry.utils.getType(value) !== "Object") {
                flags.redraw = true;
                continue;
            }
            for (const key of Object.keys(value)) {
                const names = MODULE_FLAG_RENDER_FLAGS[key.replace(/^-=/, "")];
                if (names) add(names);
                else flags.redraw = true;
            }
        }
        return flags;
    }

    static reload(parent, token) {
        const token3d = new Token3D(token, parent);
        pendingLoads.set(token.id, token3d);
        const settle = () => {
            if (pendingLoads.get(token.id) === token3d) pendingLoads.delete(token.id);
        };
        token3d.load().then(
            () => {
                settle();
                if (token3d._destroyed) return;
                const current = parent.tokens[token.id];
                if (token.destroyed || !parent._active || (current && current !== token3d)) return token3d.destroy();
                parent.tokens[token.id] = token3d;
                parent.scene.add(token3d.mesh);
                if (token3d._redrawQueued) token3d.renderFlags.set({ redraw: true });
            },
            (error) => {
                settle();
                console.error("3D Canvas | Error loading token", error);
            },
        );
        return token3d;
    }

    constructor(tokenDocument, parent) {
        super();
        this.token = tokenDocument;
        this.type = "Token";
        this.embeddedName = "Token";
        this.placeable = this.token;
        this.document = this.token.document;
        this.documentSource = this.document._source;
        this.#tokenHeight = Math.min(this.document.width, this.document.height) * this.document.parent.dimensions.distance * 0.89;
        this._shaderSize = Math.max(this.baseDocumentWidth, this.baseDocumentHeight);
        this.isOwner = this.token.isOwner;
        this._parent = parent;
        this.isBase = game.settings.get("levels-3d-preview", "baseStyle") !== "image";
        this.baseMode = game.settings.get("levels-3d-preview", "baseStyle");
        this.facingBase = !!game.Levels3DPreview.CONFIG.tokenBase.find((b) => b?.id === this.baseMode)?.facing;
        this.color = this.getColor();
        this.factor = factor;
        this.dispositionColor = this.getDispColor();
        this.reticule = createTargetReticule();
        this.targetSize = 0.1;
        this.baseDepth = 0.008 * (canvas.grid.size / 100);
        this.elevation3d = 0;
        this.materialsCache = {};
        this.proneHandler = {};
        this.combatColor = new THREE.Color("#005eff");
        this._loaded = false;
        game.Levels3DPreview.particleSystem.stop(this.particleEffectId);
        this.getFlags();
        this._baseColor = new THREE.Color(this.baseColor);
        this.forceDrawBars = this.drawBars;
        this.drawBars = foundry.utils.debounce(this.drawBars, 100);
        this.drawName = foundry.utils.debounce(this.drawName, 100);
        this.drawHeightIndicatorDebounced = foundry.utils.debounce(this.drawHeightIndicator, 100);
        this.updateGhostHeightIndicatorDebounced = foundry.utils.debounce(this.updateGhostHeightIndicator, 60);
        this.animationHandler = new TokenAnimationHandler(this);
    }
    #tokenHeight = null;

    getFlags() {
        this.gtflPath = this.document.getFlag("levels-3d-preview", "model3d") ?? "";
        this.baseColor = game.settings.get("levels-3d-preview", "solidBaseColor");
        this.autoCenter = this.document.getFlag("levels-3d-preview", "autoCenter") ?? false;
        this.shaders = this.document.getFlag("levels-3d-preview", "shaders") ?? {};
        this.auraRange = this.document.getFlag("levels-3d-preview", "auraRange") ?? 0;
        this.auraColor = this.document.getFlag("levels-3d-preview", "auraColor") ?? "#ffffff";
        this.rotationX = Math.toRadians(this.document.getFlag("levels-3d-preview", "rotationX") ?? 0);
        this.rotationY = Math.toRadians(this.document.getFlag("levels-3d-preview", "rotationY") ?? 0);
        this.rotationZ = Math.toRadians(this.document.getFlag("levels-3d-preview", "rotationZ") ?? 0);
        this.offsetX = this.document.getFlag("levels-3d-preview", "offsetX") ?? 0;
        this.offsetY = this.document.getFlag("levels-3d-preview", "offsetY") ?? 0;
        this.offsetZ = this.document.getFlag("levels-3d-preview", "offsetZ") ?? 0;
        this.scale = this.document.getFlag("levels-3d-preview", "scale") ?? 1;
        this.enableAnim = this.document.getFlag("levels-3d-preview", "enableAnim") ?? true;
        this.animIndex = this.document.getFlag("levels-3d-preview", "animIndex") ?? 0;
        this.animSpeed = this.document.getFlag("levels-3d-preview", "animSpeed") ?? 1;
        this.interactive = true;
        this.draggable = true;
        this.color = this.document.getFlag("levels-3d-preview", "color") ?? "#ffffff";
        this.material = this.document.getFlag("levels-3d-preview", "material") ?? "";
        this.imageTexture = this.document.getFlag("levels-3d-preview", "imageTexture") ?? "";
        this.collisionPlane = true;
        this.flatTokenStyle = this.document.getFlag("levels-3d-preview", "flatTokenStyle") ?? "default";
        this.isMedallion = isMedallionToken(this.document, this.gtflPath, this.flatTokenStyle, this.imageTexture);
        const globalFlatTokenStyle = game.settings.get("levels-3d-preview", "flatTokenStyle") ?? "default";
        if (this.flatTokenStyle === "default") this.flatTokenStyle = globalFlatTokenStyle;

        this.standupFace = this.flatTokenStyle == "flat";
        this.wasFreeMode = this.document.getFlag("levels-3d-preview", "wasFreeMode") ?? false;
        this.removeBase = game.settings.get("levels-3d-preview", "removeModelBase");
        this.attachments = this.document.getFlag("levels-3d-preview", "attachments") ?? [];
        this.particleData = this.getParticleData();
    }

    async load() {
        if (!this.gtflPath && !this.imageTexture) this.imageTexture = this.documentSource.texture.src;
        this.texture = await this._parent.helpers.loadTexture(this.imageTexture); //this.loadTexture();
        if (!this.texture?.image) this.texture = await this._parent.helpers.loadTexture(CONST.DEFAULT_TOKEN);
        const token3d = this.gtflPath || this.imageTexture ? await this.loadModel() : this.draw();
        if (this._destroyed) return token3d;
        if (this.document.light.bright !== 0 || this.document.light.dim) this.loadLight();
        this._loaded = true;
        await this.initShaders();
        if (this._destroyed) return token3d;
        this._parent.detectionLook?.prewarm(this);
        this.animationHandler.init();
        if (this.particleData.type != "none") this.initParticle();
        const boundingBoxDepth = ((this.baseLosHeight - this.document.elevation) * canvas.scene.dimensions.size) / canvas.dimensions.distance / factor;
        const boundingBox = new THREE.BoxGeometry((this.baseDocumentWidth * canvas.grid.size) / factor, boundingBoxDepth, (this.baseDocumentHeight * canvas.grid.size) / factor);
        const boundingMesh = new THREE.Mesh(boundingBox, new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true, transparent: true, opacity: 1 }));
        boundingMesh.position.set(0, boundingBoxDepth / 2, 0);
        this.boundingMesh = boundingMesh;
        return token3d;
    }
    //remove
    async loadTexture() {
        if (!this.imageTexture) return null;
        const extension = this.imageTexture.split(".").pop();
        const isVideo = extension == "mp4" || extension == "webm" || extension == "ogg" || extension == "mov" || extension == "apng";
        if (isVideo) {
            let video;
            let videoTexture;
            video = document.createElement("video");
            video.id = "video";
            video.loop = true;
            video.crossOrigin = "anonymous";
            video.autoplay = true;
            video.muted = true;
            video.playsinline = true;
            video.style.display = "none";
            video.style.height = "auto";
            video.style.width = "auto";
            video.innerHTML = `<source src="${this.imageTexture}" type='video/${extension};'>`;
            document.body.append(video);
            await resolveMetadata(video);
            videoTexture = new THREE.VideoTexture(video);
            videoTexture.format = THREE.RGBAFormat;
            this.isVideo = true;
            return videoTexture;
        } else {
            return await new THREE.TextureLoader().loadAsync(this.imageTexture);
        }

        function resolveMetadata(video) {
            return new Promise((resolve) => {
                video.onloadedmetadata = () => {
                    resolve(video);
                };
            });
        }
    }

    async getModel() {
        if (!this.gtflPath) {
            if (this.isMedallion) return await buildMedallion(this);
            if (this.flatTokenStyle == "extruded" && this.texture.image) {
                const standup3d = await imageTo3d(this.texture.image);
                this.standUp = true;
                this.standUpMesh = standup3d;
                this.pathTraced = true;
                return {
                    object: standup3d,
                    scene: standup3d,
                    model: standup3d,
                };
            } else if (this.flatTokenStyle == "coin" && this.texture.image) {
                const coinDepth = 0.1;
                const borderRadius = 1.005;
                const coinRadius = 0.5;
                const coinGeometry = new THREE.CylinderGeometry(coinRadius, coinRadius, coinDepth, 32);
                coinGeometry.translate(0, coinDepth / 2, 0);
                coinGeometry.rotateY(Math.PI / 2);

                const coinMaterial = new THREE.MeshStandardMaterial({
                    map: this.texture,
                    roughness: 1,
                    metalness: 0,
                });

                const borderColor = this.color == "#ffffff" ? "#000000" : this.color;

                const sideMaterial =
                    coinBorderMaterialCache[borderColor] ??
                    new THREE.MeshStandardMaterial({
                        color: borderColor,
                        roughness: 1,
                        metalness: 0,
                    });

                coinBorderMaterialCache[borderColor] = sideMaterial;

                const innerCoin = new THREE.Mesh(coinGeometry, coinMaterial);
                const outerCoin = new THREE.Mesh(coinGeometry, sideMaterial);
                outerCoin.scale.set(borderRadius, 1, borderRadius);
                outerCoin.position.y -= 0.001;
                const coin = new THREE.Group();
                coin.add(outerCoin);
                coin.add(innerCoin);
                return {
                    object: coin,
                    scene: coin,
                    model: coin,
                };
            } else if (this.flatTokenStyle == "flat" || !this.texture.image) {
                const texture = this.texture;
                texture.colorSpace = THREE.SRGBColorSpace;
                const geometry = new THREE.PlaneGeometry((texture.image?.width || texture.image?.videoWidth || 1) / 1000, (texture.image?.height || texture.image?.videoHeight || 1) / 1000);
                const material = new THREE.MeshBasicMaterial();
                const standupModel = new THREE.Mesh(geometry, material);
                standupModel.userData.standupModel = true;
                const object = new THREE.Group();
                object.add(standupModel);
                this.standUp = true;
                this.standUpMesh = object;
                return {
                    object: object,
                    scene: object,
                    model: object,
                };
            }
        }
        const filePath = this.gtflPath;
        const extension = filePath.split(".").pop().toLowerCase();
        const model = await game.Levels3DPreview.helpers.loadModel(this.gtflPath);
        if (model) return model;
        //make 1x1 cube
        const errText = game.i18n.localize("levels3dpreview.errors.filenotsupported") + "(" + extension + "): " + filePath + " Token: " + this.document.name;
        console.error(errText);
        ui.notifications.error(errText);
        const geometry = new THREE.BoxGeometry(1, 1, 1);
        const material = new THREE.MeshBasicMaterial();
        const object = new THREE.Mesh(geometry, material);
        this.standUp = true;
        return {
            object: object,
            scene: object,
            model: object,
        };
    }

    removeBaseAndReposition(object) {
        let model = object?.scene;
        if (!model) return;
        let base, baseTop;
        model.traverse((child) => {
            if (child.name === "base") base = child;
            if (child.name === "baseTop") baseTop = child;
        });
        if (!base) return;
        const groundOffset = object?.object?.asset?.extras?.heroForge?.groundOffset ?? 0;
        base?.removeFromParent();
        baseTop?.removeFromParent();
        model.children.forEach((c) => {
            c.position.y += groundOffset;
        });
    }

    async loadModel() {
        //Load Model
        const loaded = await this.getModel();
        const object = loaded.object;
        const scene = loaded.scene;
        const model = loaded.model;
        if (this.removeBase) {
            this.removeBaseAndReposition(loaded);
            //this.removeBaseAndReposition(object);
        }

        if (!this.isMedallion) await this.setMaterial(model);
        await this.setPortrait(model);
        //Apply rotation
        model.rotation.set(this.rotationX + model.rotation._x, this.rotationY + model.rotation._y, this.rotationZ + model.rotation._z);
        //Calculate scale
        resetSkinnedBounds(scene);
        const originalSize = new THREE.Box3().setFromObject(scene).getSize(new THREE.Vector3());
        const maxSize = Math.max(originalSize.x, originalSize.y, originalSize.z);
        const targetScale = Math.min(this.baseDocumentWidth * canvas.grid.size, this.baseDocumentHeight * canvas.grid.size) / this.factor;
        const scaleFactor = targetScale / maxSize;
        const scale = this.isMedallion ? 1 : this.scale * scaleFactor;
        this.hasGeometry = model.geometry ? true : false;
        model.scale.set(scale, scale, scale);
        //Define hitbox and set offset parameters
        resetSkinnedBounds(scene);
        let box = new THREE.Box3().setFromObject(scene);
        let center = box.getCenter(new THREE.Vector3());
        const updatedSize = box.getSize(new THREE.Vector3());
        this.isModel = true;
        let centerOffset = {
            x: this.offsetX / factor + (this.autoCenter ? -center.x : 0),
            y: this.offsetY / factor + 0,
            z: this.offsetZ / factor + (this.autoCenter ? -center.z : 0),
        };

        if (this.standUp) {
            centerOffset.y += updatedSize.y / 2;
        }
        this.mixerAnimations = [];
        if (object.animations.length > 0 && this.enableAnim) {
            this.mixerAnimations = object.animations;
            if (!object.animations[this.animIndex]) {
                console.error("Animation index out of bounds", this.token);
            } else {
                this.mixer = new THREE.AnimationMixer(scene);
                this.mixer.timeScale = this.animSpeed;
                object.animations.forEach((anim) => {
                    this.mixer.clipAction(anim);
                });
                this.mixer._actions[this.animIndex].play();
            }
        }
        model.position.set(centerOffset.x, centerOffset.y, centerOffset.z);
        model.traverse((child) => {
            if (child.isMesh && !this.standUp && !this.isMedallion) {
                child.castShadow = true;
                child.receiveShadow = true;
                if (this.collisionPlane) child.geometry.computeBoundsTree();
            }
            if (child.isSkinnedMesh) prepareSkinnedPicking(child.geometry);
        });
        model.userData.draggable = true;
        model.userData.name = this.gtflPath;
        this.model = model;
        this._skinnedBoundsPosed = false;
        resetSkinnedBounds(scene);
        const bbBox = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3());
        this.bb = {
            width: bbBox.x,
            height: bbBox.z,
            depth: bbBox.y,
        };
        const pivot = new THREE.Group();
        pivot.add(model);
        //create hitbox
        const height = box.max.y - box.min.y;
        const width = box.max.x - box.min.x;
        const depth = box.max.z - box.min.z;
        const maxDim = Math.max(height, width, depth);
        const hitbox = new THREE.Mesh(
            new THREE.BoxGeometry(width || maxDim, height || maxDim, depth || maxDim),
            new THREE.MeshBasicMaterial({
                color: 0xffffff,
                wireframe: true,
                transparent: true,
                opacity: 1,
                visible: false,
            }),
        );
        hitbox.position.set(0, center.y + centerOffset.y, 0);

        this.hitbox = hitbox;
        this.hitbox.geometry.computeBoundingBox();
        this._size = this.hitbox.geometry.boundingBox.getSize(new THREE.Vector3());

        this.mesh = pivot;
        this.adjust = {
            x: this.offsetX / factor,
            y: this.offsetY / factor,
            z: this.offsetZ / factor,
        };
        this.mesh.userData.hitbox = this.mesh;
        this.mesh.userData.draggable = this.draggable;
        this.mesh.userData.interactive = this.interactive;
        this.mesh.userData.isHitbox = false;
        this.mesh.userData.entity3D = this;
        this.mesh.userData.documentName = this.document.documentName;
        this.targetContainer = new THREE.Group();
        this.mesh.add(this.targetContainer);
        this.effectsContainer = new THREE.Group();
        this.effectsContainer.visible = true;
        this.mesh.add(this.effectsContainer);
        this.border = new THREE.Group();
        this.mesh.add(this.border);
        await this.loadAttachments(this.model);
        if (this.token.destroyed) return this;
        //this.setUpProne();
        this.drawBorder();
        this.drawName();
        this.drawBars();
        this.drawAura();
        this.reDraw(true);
        this.setPosition(true);
        return this;
    }

    async loadAttachments(object) {
        for (const attachment of this.attachments) {
            if (attachment.hidden) continue;
            const attachmentModel = await game.Levels3DPreview.helpers.loadModel(attachment.src);
            const attachmentObject = attachmentModel?.scene;
            if (!attachmentObject) {
                const err = game.i18n.localize("levels3dpreview.errors.attachmentNotFound").replace("%token%", this.token?.document?.name).replace("%attachment%", attachment.src);
                ui.notifications.error(err);
                continue;
            }
            const matrix = new THREE.Matrix4();
            matrix.fromArray(attachment.matrix);
            attachmentObject.applyMatrix4(matrix);
            if (attachmentObject) {
                object.add(attachmentObject);
            }
        }
    }

    async setMaterial(model) {
        let materialType = this.material;
        if ((!this.material || this.material === "none") && !this.standUp) return;
        if (materialType === "pbr") return await this.loadPBRMat(model);

        if (materialType.includes("preset-")) {
            const material = this._parent.presetMaterialHandler.get(materialType);
            material.color = new THREE.Color(this.color);
            if (model.children?.length) {
                model.traverse((child) => {
                    if (child.isMesh) {
                        child.material = material;
                    }
                });
            }
            return;
        }
        //model.geometry.uvsNeedUpdate = true;
        //model.geometry.buffersNeedUpdate = true;
        let roughness = 0;
        let metalness = 0;
        let color = new THREE.Color(this.color);
        switch (materialType) {
            case "basic":
                break;
            case "metal":
                roughness = 0.5;
                metalness = 0.8;
                break;
            case "plastic":
                roughness = 0.6;
                break;
            case "wood":
                roughness = 1;
                break;
        }

        if (materialType === "texcol") {
            model.traverse((child) => {
                if (child.isMesh) {
                    if (this.color) child.material.color = new THREE.Color(this.color);
                    child.material.map = this.texture;
                }
            });
            return;
        }

        const matData = {
            color: color,
            roughness: roughness,
            side: !this.gtflPath ? THREE.DoubleSide : THREE.FrontSide,
            metalness: metalness,
            map: this.texture, //new THREE.TextureLoader().load(this.imageTexture) : null,
            //depthWrite: this.texture && !this.gtflPath ? false : true,
            transparent: false,
            alphaTest: 0.99,
        };

        if (this.pathTraced) {
            delete matData.transparent;
            delete matData.alphaTest;
            this.texture.wrapS = THREE.ClampToEdgeWrapping;
            this.texture.wrapT = THREE.ClampToEdgeWrapping;
            this.texture.repeat.set(1, 1);
        }

        const material = materialType === "basic" ? new THREE.MeshBasicMaterial(matData) : new THREE.MeshStandardMaterial(matData);

        if (this.pathTraced) {
            const customBlendMap = "#ifdef USE_MAP\n\tvec4 texelColor = texture2D( map, vMapUv );\n\tdiffuseColor.rgb = mix(diffuseColor.rgb, texelColor.rgb, texelColor.a);\n#endif";
            material.onBeforeCompile = (shader) => {
                shader.fragmentShader = shader.fragmentShader.replace("#include <map_fragment>", customBlendMap);
            };
        }

        model.traverse((child) => {
            if (child.isMesh) {
                child.material = material;
            }
        });
    }

    async setPortrait(model) {
        let portraitMesh = null;
        if (model.children?.length) {
            model.traverse((child) => {
                if (child.isMesh) {
                    if (child.name === "portrait-target") {
                        portraitMesh = child;
                    }
                }
            });
        }
        if (portraitMesh) {
            const text = await this._parent.helpers.loadTexture(this.token.actor?.img ?? this.documentSource.texture.src);
            portraitMesh.material = new THREE.MeshStandardMaterial({
                map: text,
            });
        }
    }

    async loadPBRMat(model) {
        const material = await this._parent.helpers.getPBRMat(this.imageTexture);
        if (model.material) {
            model.material = material;
        }
        if (model.children?.length) {
            model.traverse((child) => {
                if (child.isMesh) {
                    child.material = material;
                }
            });
        }
    }

    getWorldBoundingBox() {
        const boundingMesh = this.boundingMesh;
        const originalPosition = boundingMesh.position.clone();
        this.mesh.add(boundingMesh);
        boundingMesh.updateMatrixWorld(true);
        this._parent.scene.attach(boundingMesh);
        boundingMesh.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(boundingMesh);
        this._parent.scene.remove(boundingMesh);
        boundingMesh.position.copy(originalPosition);
        return box;
    }

    loadLight() {
        this.light = new Light3D(this.token, this._parent, true);
        this.light.light3d.position.set(0, this.d / 2, 0);
        this.mesh.add(this.light.light3d);
        this.setPosition(true);
    }

    refreshLight() {
        if (!this.light) {
            if (this.document.light.bright !== 0 || this.document.light.dim) this.loadLight();
            return;
        }
        if (!this.document.light.bright && !this.document.light.dim) {
            this.light.destroy();
            this.light = null;
            return;
        }
        if (this.light.isPointLight !== (this.document.light.angle == 360)) {
            this.light.destroy();
            this.loadLight();
            return;
        }
        this.light.refresh();
        this.light.light3d.position.set(0, this.d / 2, 0);
        this.setPosition();
    }

    draw() {
        const token = this.token;
        const f = this.factor;
        const w = token.w / f;
        const h = token.h / f;
        const d = ((this.baseLosHeight - token.document.elevation) * canvas.scene.dimensions.size) / canvas.dimensions.distance / f;
        //create a box
        const color = this.color;
        const geometry = new THREE.BoxGeometry(w, d, h);
        const material = new THREE.MeshMatcapMaterial({
            color: color,
            opacity: 0.5,
            transparent: true,
            side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(geometry, material);
        mesh.tokenId = token.id;
        this.mesh = mesh;
        this.setPosition(true);
        return this;
    }

    async forceUpdatePositionFrom3D(animate = false, useSnapped = false) {
        if (!game.user.isGM) return;
        this.skipMoveAnimation = true;
        const x3d = this.mesh.position.x;
        const y3d = this.mesh.position.y;
        const z3d = this.mesh.position.z;
        const x = x3d * this.factor - this.token.w / 2;
        const y = z3d * this.factor - this.token.h / 2;
        const z = Math.round(((y3d * this.factor * canvas.dimensions.distance) / canvas.dimensions.size) * 100) / 100;
        const snapped = canvas.grid.getSnappedPoint({ x, y }, { mode: CONST.GRID_SNAPPING_MODES.TOP_LEFT_CORNER });
        const dest = {
            x: useSnapped ? snapped.x : x,
            y: useSnapped ? snapped.y : y,
            elevation: z,
            //rotation: (this.document.rotation + Math.toDegrees(this.mesh.getWorldQuaternion(new THREE.Quaternion()).y)) % 360,
        };
        this.document.update(dest, { animate: animate });
    }

    updatePositionFrom3D(e) {
        this.skipMoveAnimation = true;
        const useSnapped = canvas.scene.grid.type && !e.shiftKey;
        const x3d = this.mesh.position.x;
        const y3d = this.mesh.position.y;
        const z3d = this.mesh.position.z;
        const x = x3d * this.factor - this.token.w / 2;
        const y = z3d * this.factor - this.token.h / 2;
        const z = Math.round(((y3d * this.factor * canvas.dimensions.distance) / canvas.dimensions.size) * 100) / 100;
        const snapped = canvas.grid.getSnappedPoint({ x, y }, { mode: CONST.GRID_SNAPPING_MODES.TOP_LEFT_CORNER });
        const dest = {
            x: useSnapped ? snapped.x : x,
            y: useSnapped ? snapped.y : y,
            elevation: z,
        };
        if (!game.user.isGM) {
            if (game.paused) return false;
            const center = canvas.grid.getCenterPoint({ x, y });
            const geometryCollisions = game.Levels3DPreview?.object3dSight;
            let collides;
            if (geometryCollisions) {
                collides = game.Levels3DPreview.interactionManager.computeSightCollision(
                    {
                        x: this.token.center.x,
                        y: this.token.center.y,
                        z: this.baseLosHeight,
                    },
                    {
                        x: dest.x + this.baseDocumentWidth * canvas.grid.size * 0.5,
                        y: dest.y + this.baseDocumentHeight * canvas.grid.size * 0.5,
                        z: dest.elevation + this.tokenHeight,
                    },
                    "move",
                );
            } else {
                collides = this.token.checkCollision(center);
            }
            if (collides) {
                ui.notifications.error("RULER.MovementCollision", { localize: true });
                return false;
            }
        }
        const deltas = {
            x: dest.x - this.document.x,
            y: dest.y - this.document.y,
            elevation: dest.elevation - this.document.elevation,
        };
        let updates = [];
        for (let token of canvas.tokens.controlled) {
            updates.push({
                _id: token.id,
                x: token.document.x + deltas.x,
                y: token.document.y + deltas.y,
                elevation: Math.round((token.document.elevation + deltas.elevation) * 1000) / 1000,
                flags: {
                    "levels-3d-preview": {
                        wasFreeMode: !!this.wasFreeMode,
                    },
                },
            });
        }
        canvas.scene.updateEmbeddedDocuments("Token", updates);
        return true;
    }

    createDragGhost() {
        if (this.hasClone) return this.hasClone;
        if (!this.mesh) return null;
        const userDataCache = new Map();
        this.mesh.traverse((child) => {
            if (child.userData) {
                userDataCache.set(child, child.userData);
                child.userData = {};
            }
        });
        let ghost;
        try {
            ghost = this.mesh.clone();
        } finally {
            this.mesh.traverse((child) => {
                if (userDataCache.has(child)) child.userData = userDataCache.get(child);
            });
        }
        const lights = [];
        ghost.traverse((child) => {
            if (child.isLight || child.isClusterLight) lights.push(child);
            child.userData.ignoreHover = true;
            child.userData.noIntersect = true;
        });
        lights.forEach((light) => light.removeFromParent());
        for (const child of ghost.children.filter((c) => c.name === "heightIndicator")) ghost.remove(child);
        ghost.userData.original = this;
        ghost.head = this.head;
        ghost.mid = this.mid;
        this.hasClone = ghost;
        this.updateHiden();
        this._parent.scene.add(ghost);
        return ghost;
    }

    updateDragGhost(destination, { immediate = false } = {}) {
        const ghost = this.hasClone;
        if (!ghost || !destination) return;
        const center = this.document.getCenterPoint(destination);
        const target = coords3d.posCanvasTo3d({ x: center.x, y: center.y, z: destination.elevation ?? this.document.elevation });
        if (immediate || ghost.position.distanceTo(target) > 50) ghost.position.copy(target);
        else ghost.position.lerp(target, 0.4);
        if (this.mesh) ghost.rotation.copy(this.mesh.rotation);
        if (!ghost._indicatorTarget || ghost._indicatorTarget.distanceToSquared(target) > 1e-8) {
            ghost._indicatorTarget = target.clone();
            this.updateGhostHeightIndicatorDebounced();
        }
    }

    updateGhostHeightIndicator() {
        const ghost = this.hasClone;
        if (!ghost) return;
        if (ghost.heightIndicator) {
            ghost.remove(ghost.heightIndicator);
            ghost.heightIndicator = null;
        }
        const group = this._buildHeightIndicator(ghost._indicatorTarget ?? ghost.position);
        if (!group) return;
        ghost.heightIndicator = group;
        ghost.add(group);
    }

    destroyDragGhost() {
        const ghost = this.hasClone;
        if (!ghost) return;
        this._parent.scene.remove(ghost);
        this.hasClone = null;
        this.updateHiden();
    }

    setPosition(force = false) {
        const mesh = this.mesh;
        if (!mesh) return;
        const token = this.token;
        const f = this.factor;

        this.setPositionFrom2D(force);

        const yPosition = (token.document.elevation * canvas.scene.dimensions.size) / canvas.dimensions.distance / f;
        mesh.position.y = yPosition;
        this.elevation3d = yPosition;
        if (this._indicatorElevation !== token.document.elevation) {
            this._indicatorElevation = token.document.elevation;
            if (this.heightIndicator?.parent || token.controlled || token.hover) this.drawHeightIndicatorDebounced();
        }

        const rotations = {
            x: 0,
            y: -((token.mesh?.destroyed ? null : token.mesh?.rotation) ?? Math.toRadians(token.document?.rotation ?? 0)),
            z: 0,
        };
        mesh.rotation.set(rotations.x, rotations.y, rotations.z);
        if (this.border && !this.facingBase) {
            this.border.rotation.set(-rotations.x, -rotations.y, -rotations.z);
        }
        if (this.light && this.document.light.angle != 360) {
            const rotationy = rotations.y;
            const distance = 1;
            const lx = Math.sin(rotationy) * distance + mesh.position.x;
            const ly = yPosition + this.d / 2;
            const lz = Math.cos(rotationy) * distance + mesh.position.z;
            this.light.light3d.target.position.set(lx, ly, lz);
            this.light.light3d.target.updateMatrixWorld();
        }
    }

    get documentCenter() {
        return {
            x: this.document.x + (this.baseDocumentWidth / 2) * canvas.grid.size,
            y: this.document.y + (this.baseDocumentHeight / 2) * canvas.grid.size,
        };
    }
    
    get tokenHeight() {
        const modelHeight = (this.d || 0) * factor / canvas.dimensions.distancePixels;
        if (modelHeight < canvas.dimensions.distance / 3) return this.#tokenHeight
        return modelHeight;
    }

    get baseLosHeight() {
        return this.token.document.elevation + this.tokenHeight * 0.89;
    }

    get losHeight() {
        return cappedEyeHeight(this, this.baseLosHeight);
    }

    get visibleHeight() {
        const elevation = this.token.document.elevation;
        return Math.max(0, cappedEyeHeight(this, elevation + this.tokenHeight) - elevation);
    }

    setPositionFrom2D(force = false) {
        const tokenCenter = force ? this.documentCenter : this.token.center;
        if (!this.mesh) return;
        const f = this.factor;
        const x = tokenCenter.x / f;
        const z = tokenCenter.y / f;
        this.mesh.position.x = x;
        this.mesh.position.z = z;
    }

    reDraw(firstDraw = false) {
        this.drawTargets();
        this.drawEffects(firstDraw);
        this.refreshBorder();
        this.setReticule();
        this.dispatchDrawHeightIndicator();
        this.refreshOutline();
    }

    drawAura() {
        if (!this.auraRange || this.aura || !this.mesh) return;
        this.aura = new RangeRingEffect(this, this.auraRange, this.auraColor);
    }

    refreshOutline() {
        const object3D = this.model;
        if (!object3D) return;
        game.Levels3DPreview.outline.toggleControlled(object3D, this.token.controlled);
        game.Levels3DPreview.outline.toggleHovered(object3D, (this.token.hover && !this.token.controlled) || this.token.layer.highlightObjects, this.token?.document?.disposition);
    }

    updateAnimation() {
        if (!this.mixer) return;
        const currAction = this.mixer._actions.find((a) => a.isRunning());
        this.animIndex = this.document.getFlag("levels-3d-preview", "animIndex") ?? 0;
        const newAction = this.mixer._actions.find((a) => a._clip.uuid == this.mixerAnimations[this.animIndex]?.uuid);
        for (let act of this.mixer._actions) {
            if (act != newAction && act != currAction) {
                act.stop();
                act.enabled = false;
            }
        }
        if (this.mixerAnimations.length > 0 && this.enableAnim) {
            if (!this.mixerAnimations[this.animIndex]) {
                console.error("Animation index out of bounds", this.token);
            } else {
                if (!newAction) return;
                newAction.enabled = true;
                if (!currAction) newAction.reset().play();
                else currAction.crossFadeTo(newAction, 0.3).play(); //this.mixer.clipAction( this.mixerAnimations[this.animIndex] ).play();
            }
        }
    }

    drawTargets() {
        this.reticule.visible = this.token.targeted.has(game.user);
        if (this.reticule.visible) fitTargetReticule(this.reticule, this.token);
        if (!this.targetContainer) return;
        const colors = Array.from(this.token.targeted)
            .filter((user) => user !== game.user)
            .map((user) => user.color.css);
        drawTargetChevrons(this.targetContainer, colors, this.d, this.mesh.rotation);
    }

    setReticule() {
        if (this.reticule.parent !== this.mesh) this.mesh.add(this.reticule);
        fitTargetReticule(this.reticule, this.token);
        this.reticule.position.y = this.d / 2;
        this.reticule.userData.ignoreHover = true;
        this.reticule.userData.interactive = false;
        this.reticule.userData.noIntersect = true;
    }

    dispatchDrawHeightIndicator() {
        if (!this.token.controlled && !this.token.hover) {
            if (this.heightIndicator) {
                this.mesh.remove(this.heightIndicator);
            }
            return;
        }

        if (this.heightIndicator?.visible && this.heightIndicator?.parent) return this.drawHeightIndicatorDebounced();
        this.drawHeightIndicator();
    }

    drawHeightIndicator() {
        if (this.heightIndicator) {
            this.mesh.remove(this.heightIndicator);
        }
        if (!this.token.controlled && !this.token.hover) return;
        const group = this._buildHeightIndicator(this.mesh.position);
        if (!group) return;
        this.heightIndicator = group;
        this.mesh.add(group);
    }

    _buildHeightIndicator(position) {
        const pos = position.clone();
        const targetPos = position.clone();
        targetPos.y = -100000;
        const collision = game.Levels3DPreview.interactionManager.computeSightCollisionFrom3DPositions(pos, targetPos, "move", true, true, false, true);
        if (!collision[0] || (collision[0] && collision[0].distance < 0.1)) return null;

        const grid = canvas.dimensions.size / factor;
        const color = this.getHeightIndicatorColor();
        const height = collision ? collision[0].distance : 0;

        //Create the group
        const heightIndicatorGroup = new THREE.Group();
        heightIndicatorGroup.name = "heightIndicator";
        heightIndicatorGroup.userData.ignoreHover = true;
        heightIndicatorGroup.userData.interactive = false;
        heightIndicatorGroup.userData.ignoreIntersect = true;

        //Create the height column
        const indicatorGeometry = new THREE.CylinderGeometry(0.001, 0.001, height, 4);
        indicatorGeometry.translate(0, -height / 2, 0);
        const indicatorMaterial = this.getHeightIndicatorMaterial(color, grid, "height");
        const indicatorMesh = new THREE.Mesh(indicatorGeometry, indicatorMaterial);
        indicatorMesh.rotation.x = Math.PI;
        indicatorMesh.position.y = -height;
        heightIndicatorGroup.add(indicatorMesh);

        //Create the base
        const radialMaterial = this.getHeightIndicatorMaterial(color, grid, "base");
        const baseGeometry = new THREE.CylinderGeometry(grid / 2, grid / 2, 0.01, 16);
        const baseMesh = new THREE.Mesh(baseGeometry, radialMaterial);
        baseMesh.position.y = -height;
        heightIndicatorGroup.add(baseMesh);

        //Create the diamond indicators
        const diamondMaterial = this.getHeightIndicatorMaterial(color, grid, "diamond");
        const diamondMesh = new THREE.Mesh(diamondGeometry, diamondMaterial);
        const count = parseInt(height / grid);
        for (let i = 0; i < count; i++) {
            const diamond = diamondMesh.clone();
            diamond.position.y = -height + grid * (i + 1);
            heightIndicatorGroup.add(diamond);
        }

        heightIndicatorGroup.traverse((child) => {
            child.userData.ignoreHover = true;
            child.userData.interactive = false;
            child.userData.ignoreIntersect = true;
            child.userData.noIntersect = true;
        });
        heightIndicatorGroup.visible = true;
        return heightIndicatorGroup;
    }

    getHeightIndicatorMaterial(color, grid, type) {
        const hexColor = color.getHexString();
        const baseMaterialKey = `${grid}-${hexColor}-${type}`;
        if (heightHighlightMaterialCache[baseMaterialKey]) return heightHighlightMaterialCache[baseMaterialKey];
        let material;
        switch (type) {
            case "height":
                material = heightHighlightShaderMaterial.clone();
                material.uniforms.curvecolor.value = color;
                material.uniforms.gridSize.value = grid;
                break;
            case "base":
                material = radialGradientShaderMaterial.clone();
                material.uniforms.curvecolor.value = color;
                material.uniforms.gridSize.value = grid;
                break;
            case "diamond":
                material = radialGradientShaderMaterial.clone();
                material.uniforms.curvecolor.value = color;
                material.uniforms.gridSize.value = 0.02;
                material.uniforms.reverseGradient.value = true;
                break;
        }
        heightHighlightMaterialCache[baseMaterialKey] = material;
        return material;
    }

    getHeightIndicatorColor() {
        const disposition = this.document.disposition;
        let disp = "NEUTRAL";
        for (const [k, v] of Object.entries(CONST.TOKEN_DISPOSITIONS)) {
            if (v === disposition) {
                disp = k;
            }
        }
        const color = CONFIG.Canvas.dispositionColors[disp];
        return new THREE.Color(color);
    }

    get baseDocumentWidth() {
        return this.placeable?.animationContexts?.size ? this.documentSource.width : this.document.width;
    }

    get baseDocumentHeight() {
        return this.placeable?.animationContexts?.size ? this.documentSource.height : this.document.height;
    }

    get isTokenProne() {
        const token = this.token;
        const proneIds = ["prone", "unconscious", "dead", "defeated"];
        switch (game.system.id) {
            case "pf2e":
                return token.actor?.hasCondition("prone") ?? false;
            case "pf1":
                return token.actor?.effects.some((e) => e.getFlag("core", "statusId") === "pf1_prone") ?? false;
            // D35E: no prone condition?
        }
        // dnd5e, dnd4e, sfrpg, dsa5, cyberpunk2020, shadowrun5e, swade, wfrp4e, ...
        return (
            token.actor?.effects.some((e) => {
                const statuses = e.statuses;

                return proneIds.some((id) => statuses.has(id));
            }) ?? false
        );
    }

    get hidden() {
        return this.document.hidden && !this.token.hasPreview;
    }

    updateHiden() {
        if (!this._loaded || !this.mesh || !this.model) return;
        const visible = this.alwaysVisible || this.token.visible || this.token.hasPreview;
        const filter = visible ? this.token.detectionFilter ?? null : null;
        const invisible = visible && this.document.hasStatusEffect(CONFIG.specialStatusEffects.INVISIBLE);
        const hidden = visible && game.user.isGM && this.hidden;
        const look = this._look;
        if (look && look.filter === filter && look.invisible === invisible && look.hidden === hidden && look.model === this.model) return;
        this._look = { filter, invisible, hidden, model: this.model };
        this._parent.detectionLook?.sync(this, filter, invisible, hidden);
    }

    drawEffects(firstDraw = false) {
        //remove old effects
        if (!this.effectsContainer) return;
        this.updateHiden();
        const oldProne = this.isProne ? true : false;
        const defeated = this.token?.actor?.effects.some((e) => e.statuses.has(CONFIG.specialStatusEffects.DEFEATED)) || this.token?.combatant?.defeated;
        this.isProne = defeated || this.isTokenProne ? true : false;
        if (oldProne !== this.isProne) this.toggleProne();
        const actorEffects = this.token.actor?.appliedEffects.filter(e => ((e.showIcon === CONST.ACTIVE_EFFECT_SHOW_ICON.ALWAYS) || ((e.showIcon === CONST.ACTIVE_EFFECT_SHOW_ICON.CONDITIONAL) && e.isTemporary))) ?? [];
        drawEffectIcons(this, actorEffects, firstDraw);
    }

    drawBorder() {
        while (this.border.children.length) {
            const child = this.border.children[0];
            this.border.remove(child);
            this._disposeBorderChild(child);
        }

        this._setupBorderMaterials();

        this._parent.helpers.getBase().then((resp) => {
            const base = resp.model;
            if (this._destroyed) return this._disposeBorderChild(base);
            const scaleFactor = resp.scale;
            const showDisp = resp.showDisp;
            if (showDisp) {
                this.baseColor = this.dispositionColor;
            }
            const box = new THREE.Box3().setFromObject(base);
            const sphere = box.getBoundingSphere(new THREE.Sphere());
            const maxDimension = sphere.radius * 2; //Math.max(box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z);
            const maxComputed = (Math.max(this.baseDocumentWidth, this.baseDocumentHeight) * canvas.grid.size) / factor;
            const scale = (maxComputed * Math.SQRT2) / maxDimension;
            base.scale.multiplyScalar(scale * scaleFactor);
            base.position.set(0, (BASE_LIFT_UNITS * canvas.scene.dimensions.distancePixels) / factor, 0);
            const offsetMesh = base.children.find((child) => child.name == "base");
            base.traverse((child) => {
                if (child.isMesh && !(child == offsetMesh && child.material.map)) {
                    child.material.color = new THREE.Color(this.baseColor);
                }
            });
            const offsetBox = new THREE.Box3().setFromObject(offsetMesh);
            const offset = offsetBox.max.y;
            this._baseTopOffset = offset * scale * scaleFactor;
            this.model.position.y += this._baseTopOffset;
            const hlMeshes = [];
            const hlrMeshes = [];
            base.traverse((child) => {
                if (child.material?.name == "highlight") hlMeshes.push(child);
                if (child.material?.name == "highlight_ring") hlrMeshes.push(child);
            });
            this.border.userData.highlight = hlMeshes;
            this.border.userData.highlight_ring = hlrMeshes;
            this.border.add(base);
            this.refreshBorder();
            this.setUpProne(true);
        });
    }

    _disposeBorderChild(object) {
        if (!object) return;
        object.traverse((child) => {
            if (!child.isMesh) return;
            //base materials from helpers.getBase are per-instance clones, geometry is shared with the model cache
            const materials = Array.isArray(child.material) ? child.material : [child.material];
            materials.forEach((m) => m?.dispose());
        });
    }

    _setupBorderMaterials() {
        const mat1 = new THREE.MeshStandardMaterial({
            color: 0xffffff,
            emissive: 0xffffff,
            emissiveIntensity: 0.8,
            roughness: 0.4,
        });
        const mat2 = new THREE.MeshStandardMaterial({
            color: new THREE.Color(this.baseColor), //0x1c1c1c,
            roughness: 0.4,
            normalMap: this._parent.textures.indicator.normal,
            normalScale: new THREE.Vector2(0.2, 0.2),
        });
        const mat3 = mat1.clone();
        //const mat4 = mat1.clone();
        const mat4 = new THREE.MeshStandardMaterial({
            emissiveIntensity: 0.8,
        });
        mat3.emissive = this.combatColor;
        mat3.color = this.combatColor;

        this.materialsCache = {
            base: mat2,
            highlight: mat1,
            combat: mat3,
            targeted: mat4,
        };
    }

    refreshBorder() {
        this.refreshCombatHighlight();
        if (this.reticule?.visible) fitTargetReticule(this.reticule, this.token);
        if (!this.border) return;
        const isInactive = !this.token.controlled && !this.token.hover;
        const threeColor = new THREE.Color(isInactive ? this.baseColor : this.token.border?.tint);
        const isEmissive = !isInactive;
        const meshes = [...(this.border.userData.highlight ?? []), ...(this.border.userData.highlight_ring ?? [])];
        meshes.forEach((m) => {
            noVisionModeUniform(m.material).value = isEmissive;
            m.material.color = threeColor;
            m.material.emissive = isEmissive ? threeColor : new THREE.Color(0, 0, 0);
            m.material.emissiveIntensity = isEmissive ? 0.8 : 0;
        });
    }

    refreshCombatHighlight() {
        const combat = game.combat;
        const show = !!combat?.started && combat.current?.tokenId === this.token.id && game.settings.get("levels-3d-preview", "highlightCombat");
        syncCombatHighlight(this, show);
    }

    async drawName() {
        const drawName = () => {
            const style = this.token._getTextStyle();
            const name = new foundry.canvas.containers.PreciseText(this.document.name, style);
            name.anchor.set(0.5, 0);
            name.position.set(this.token.w / 2, this.token.h + 2);
            return name;
        };
        const name = drawName();

        /*name.width *= 2;
        name.height *= 2;*/
        const container = new PIXI.Container();
        container.scale.set(2, 2);
        name.visible = true;
        container.addChild(name);
        if (this._destroyed || !this.mesh) return container.destroy({ children: true });
        const cnv = await canvas.app.renderer.extract.canvas(container);
        const width = name.width / this.factor;
        const height = name.height / this.factor;
        container.destroy({ children: true });
        const texture = new THREE.CanvasTexture(cnv);
        texture.colorSpace = THREE.SRGBColorSpace;
        if (this._destroyed || !this.mesh) return texture.dispose();
        const spriteMaterial = new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            alphaTest: 0.1,
        });
        spriteMaterial.userData.noVisionMode = true;
        const sprite = new THREE.Sprite(spriteMaterial);
        sprite.center.set(0.5, 0.5);
        this._disposeSprite(this.nameplate);
        this.mesh.remove(this.nameplate);
        this.nameplate = sprite;
        this.nameplate.userData.ignoreIntersect = true;
        this.nameplate.userData.ignoreHover = true;
        this.nameplate.renderOrder = MIST_RENDER_ORDER + 1;
        this.nameplate.scale.set(width, height, 1);
        this.nameplate.position.set(0, this.d + height / 2 + 0.042 + (this.labelLift ?? 0), 0);
        this.mesh.add(this.nameplate);
        //reset name as it was changed
        //name.width /= 2;
        //name.height /= 2;
    }

    _disposeSprite(sprite) {
        if (!sprite?.material) return;
        sprite.material.map?.dispose();
        sprite.material.dispose();
    }

    async drawBars() {
        const bars = this.token?.bars;
        if (!bars || bars.destroyed || bars.bar1?.destroyed || bars.bar2?.destroyed) return;
        const bar1 = this.token.bars["bar1"].clone();
        const bar2 = this.token.bars["bar2"].clone();
        bar1.visible = true;
        bar2.visible = true;
        const container = new PIXI.Container();
        container.addChild(bar1);
        container.addChild(bar2);
        bar2.position.set(0, bar1.height + 3);
        if (this._destroyed || !this.mesh) return container.destroy({ children: true });
        const cnv = await canvas.app.renderer.extract.canvas(container);
        const width = container.width / this.factor;
        const height = container.height / this.factor;
        container.destroy({ children: true });
        const texture = new THREE.CanvasTexture(cnv);
        texture.colorSpace = THREE.SRGBColorSpace;
        if (this._destroyed || !this.mesh) return texture.dispose();
        const spriteMaterial = new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
        });
        spriteMaterial.userData.noVisionMode = true;
        const sprite = new THREE.Sprite(spriteMaterial);
        sprite.center.set(0.5, 0.5);
        this._disposeSprite(this.bars);
        this.mesh.remove(this.bars);
        this.bars = sprite;
        this.bars.userData.ignoreIntersect = true;
        this.bars.userData.ignoreHover = true;
        this.bars.renderOrder = MIST_RENDER_ORDER + 1;
        this.bars.scale.set(width, height, 1);
        this.bars.position.set(0, this.d - height + 0.037 + (this.labelLift ?? 0), 0);
        this.mesh.add(this.bars);
    }

    setUpProne() {
        if (this.proneHandler.proneInit) return;
        this.proneHandler = {};
        this.proneHandler.proneInit = true;
        this.proneHandler.originalPosition = this.model.position.clone();
        this.proneHandler.originalRotation = this.model.rotation.clone();
        this.proneHandler.originalScale = this.model.scale.clone();
        const box = new THREE.Box3().setFromObject(this.model);
        const center = box.getCenter(new THREE.Vector3());
        const dimensions = box.getSize(new THREE.Vector3());
        const offsetY = this.gtflPath && this.gtflPath.includes("[HeroForge]") ? center.y / 2 : 0;

        const targetRotation = this.model.rotation.clone();

        const targetPosition = this.model.position.clone();

        targetPosition.y = targetPosition.y - box.min.y;

        if (this.isMedallion) {
            targetRotation.x = -Math.PI / 2;
            targetPosition.copy(medallionProneTarget(this, this.model.position));
        } else if (isFlat(this.standUp)) {
            targetRotation.x = -Math.PI / 2;
            targetPosition.y = targetPosition.y - dimensions.y / 2 + 0.02;
        } else if (isBird(dimensions, center)) {
            targetRotation.z = -Math.PI;
            targetPosition.y += dimensions.y + center.y;
        } else if (isCrab(dimensions)) {
            targetRotation.z = -Math.PI;
            targetPosition.y += dimensions.y;
        } else if (isDog(dimensions)) {
            targetRotation.z = -Math.PI / 2;
            targetPosition.x -= dimensions.y / 2;
            targetPosition.y += dimensions.x / 2;
        } else if (isHuman(dimensions)) {
            targetRotation.x = -Math.PI / 2;
            targetPosition.z += dimensions.y / 2;
            targetPosition.y += dimensions.z / 2;
        }

        targetPosition.y -= offsetY;

        function isBird(box, center) {
            return isCrab(box) && center.y > box.y;
        }
        function isCrab(box) {
            return box.y < box.x && box.y < box.z;
        }
        function isDog(box) {
            return box.y > box.x && (box.x < box.z / 1.5 || box.z < box.x / 1.5);
        }
        function isFlat(box) {
            return box;
        }
        function isHuman(box) {
            return true;
        }

        this.proneHandler.targetPosition = targetPosition;
        this.proneHandler.targetRotation = targetRotation;
        if (this.isProne) {
            this.model.position.copy(this.proneHandler.targetPosition);
            this.model.rotation.copy(this.proneHandler.targetRotation);
        }
    }

    toggleProne() {
        if (!this.proneHandler.targetPosition) {
            this.setUpProne();
        }
        this.animateProne = true;
        this.proneHandler.currentDelta = 0;
        this.proneHandler.currentTarget = {};
        if (this.isProne) {
            this.proneHandler.currentTarget.position = this.proneHandler.targetPosition;
            this.proneHandler.currentTarget.rotation = this.proneHandler.targetRotation;
        } else {
            this.proneHandler.currentTarget.position = this.proneHandler.originalPosition;
            this.proneHandler.currentTarget.rotation = this.proneHandler.originalRotation;
        }
    }

    updateProne(delta) {
        this.animationHandler.animate(delta);
        if (!this.proneHandler || !this.animateProne || !this.proneHandler.currentTarget) return;
        this.proneHandler.currentDelta += delta;
        this.model.position.lerp(this.proneHandler.currentTarget.position, this.proneHandler.currentDelta);
        const oRotationV3 = new THREE.Vector3(this.proneHandler.currentTarget.rotation.x, this.proneHandler.currentTarget.rotation.y, this.proneHandler.currentTarget.rotation.z);
        const mRotationV3 = new THREE.Vector3(this.model.rotation.x, this.model.rotation.y, this.model.rotation.z);
        mRotationV3.lerp(oRotationV3, this.proneHandler.currentDelta);
        this.model.rotation.set(mRotationV3.x, mRotationV3.y, mRotationV3.z);
        if (this.proneHandler.currentDelta >= 1) {
            this.animateProne = false;
            this.model.position.set(this.proneHandler.currentTarget.position.x, this.proneHandler.currentTarget.position.y, this.proneHandler.currentTarget.position.z);
            this.model.rotation.set(this.proneHandler.currentTarget.rotation.x, this.proneHandler.currentTarget.rotation.y, this.proneHandler.currentTarget.rotation.z);
        }
    }

    faceCamera() {
        if (this.isMedallion) return faceMedallion(this, this._parent.camera);
        if (!this.model?.children[0]) return;
        const camera = this._parent.camera;
        const vector = new THREE.Vector3(0, this._parent.camera.position.y >= Number.EPSILON ? -1 : 1, 0);
        vector.applyQuaternion(camera.quaternion);
        const modelRotation = Math.abs(this.mesh.rotation.x) == Math.PI ? Math.sign(this.mesh.rotation.x) * (Math.PI + this.mesh.rotation.y) : this.mesh.rotation.y;
        const angle = Math.atan2(vector.x, vector.z) - modelRotation;
        if (this.isProne) {
            this.model.children[0].rotation.y = 0;
            this.model.children[0].rotation.z = angle;
        } else {
            this.model.children[0].rotation.z = 0;
            this.model.children[0].rotation.y = angle;
        }
    }

    updateVisibility() {
        if (this.heightIndicator) this.heightIndicator.rotation.y += 0.01;
        if (!this._loaded || !this.mesh || !this.nameplate) return;
        const visible = this.alwaysVisible || this.token.visible || this.token.hasPreview;
        this.mesh.visible = visible;
        this.updateHiden();
        this.nameplate.visible = this.token.nameplate?.visible;
        const selfLit = !!this.token.controlled;
        if (selfLit !== this._selfLit) {
            this._selfLit = selfLit;
            this.model?.traverse((mesh) => {
                if (mesh.isMesh) for (const material of [mesh.material].flat()) if (material) selfLitUniform(material).value = selfLit;
            });
        }
        if (this.bars) this.bars.visible = this.token?.bars?.visible;
        const showBase = !this._detectedKnockout || this.token.controlled || this.token.hover;
        if (this.border && this.border.visible !== showBase) this.border.visible = showBase;
    }

    getColor() {
        const hasPlayerOwner = this.token.actor?.hasPlayerOwner;
        if (!hasPlayerOwner) return 0xf2ff00;
        for (let [userId, permLevel] of Object.entries(this.token.actor.ownership)) {
            if (permLevel < 3) continue;
            const user = game.users.get(userId);
            if (!user || user.isGM) continue;
            return user.color.css;
        }
        return 0xf2ff00;
    }

    getDispColor() {
        const disposition = this.document.disposition;
        let disp = "NEUTRAL";
        for (const [k, v] of Object.entries(CONST.TOKEN_DISPOSITIONS)) {
            if (v === disposition) {
                disp = k;
            }
        }
        const color = CONFIG.Canvas.dispositionColors[disp];
        const threeColor = new THREE.Color(color);
        //saturate the color
        const hsl = threeColor.getHSL({});
        hsl.s = 1;
        return new THREE.Color().setHSL(hsl.h, hsl.s, hsl.l);
    }

    _onClickLeft(e) {
        if (this.isCaptured) return;
        const event = e;
        this.token._onClickLeft(event);
    }

    _onClickRight(e) {
        if (this.isCaptured) return;
        const event = e;
        this.token._onClickRight(event);
    }

    _onClickLeft2(e) {
        if (this.isCaptured) return;
        const event = e;
        this.token._onClickLeft2(event);
    }

    _onClickRight2(e) {
        if (this.isCaptured) return;
        const event = e;
        this.token._onClickRight2(event);
    }

    _onHoverIn(e) {
        if (this.hasClone || this.isCaptured) return;
        this.placeable._onHoverIn(e);
        this._parent.setCursor("pointer");
    }

    _onHoverOut(e) {
        if (this.hasClone || this.isCaptured) return;
        this.placeable._onHoverOut(e);
        this._parent.setCursor("auto");
    }

    destroy() {
        if (this._destroyed) return;
        this.destroyDragGhost();
        this._parent.detectionLook?.release(this);
        this.light?.destroy();
        this._parent.scene.remove(this.mesh);
        this._destroyed = true;
        const id = this.document.id;
        if (this._parent.tokens[id] === this) delete this._parent.tokens[id];
        game.Levels3DPreview.particleSystem.stop(this.particleEffectId);
        this._disposeResources();
    }

    _disposeResources() {
        //Only dispose resources owned by this token. Shared caches (targetMaterialsCache, coinBorderMaterialCache,
        //heightHighlightMaterialCache, diamondGeometry, _parent.models, helpers.textureCache) are left alone.
        try {
            if (this.mixer) {
                this.mixer.stopAllAction();
                const root = this.mixer.getRoot();
                if (root) this.mixer.uncacheRoot(root);
            }
            this._disposeSprite(this.nameplate);
            this._disposeSprite(this.bars);
            disposeEffectIcons(this);
            this.reticule?.material?.dispose();
            this.hitbox?.geometry?.dispose();
            this.hitbox?.material?.dispose();
            this.boundingMesh?.geometry?.dispose();
            this.boundingMesh?.material?.dispose();
            //base materials (clones)
            this.border?.children.forEach((child) => this._disposeBorderChild(child));
            //aura: ring geometries and material1 are shared, material2 is a per-instance clone
            this.aura?.material2?.dispose();
            //height indicator: column and base geometries are created per draw, materials and diamond geometry are cached
            this.heightIndicator?.children.forEach((child) => {
                if (child.geometry && child.geometry !== diamondGeometry) child.geometry.dispose();
            });
        } catch (e) {
            console.error("3D Canvas | Error disposing token resources", e);
        }
    }

    refresh() {
        this.renderFlags.set({ redraw: true });
    }

    redraw() {
        const parent = this._parent;
        const token = this.document.object ?? this.token;
        this.destroy();
        if (!token.destroyed && parent._active) Token3D.reload(parent, token);
    }

    get isRegistered() {
        return this._parent.tokens[this.document.id] === this;
    }

    applyRenderFlags() {
        if (!this.renderFlags.size) return;
        const flags = this.renderFlags.clear();
        if (this._destroyed) return;
        if (this.token.destroyed) {
            const object = this.document.object;
            if (!object || object.destroyed) return;
            this.token = this.placeable = object;
            if (this.light) this.light.light = object;
        }
        if (!this.isRegistered || !this.mesh) {
            this._redrawQueued = true;
            return;
        }
        if (flags.redraw) return this.redraw();
        if (flags.refreshScale) this.refreshScale();
        if (flags.refreshLight) this.refreshLight();
        if (flags.refreshAnimation) this.refreshAnimation();
        if (flags.refreshAura) this.refreshAura();
        if (flags.refreshParticles) this.refreshParticles();
        if (flags.refreshEffects) this.drawEffects();
        if (flags.refreshTarget) this.drawTargets();
        if (flags.refreshBorder || flags.refreshTarget) {
            this.refreshOutline();
            this.refreshBorder();
        }
        if (flags.refreshNameplate) this.drawName();
        if (flags.refreshBars) this.drawBars();
        if (flags.refreshPosition) this.setPosition();
    }

    refreshAnimation() {
        this.animSpeed = this.document.getFlag("levels-3d-preview", "animSpeed") ?? 1;
        if (this.mixer) this.mixer.timeScale = this.animSpeed;
        const animIndex = this.document.getFlag("levels-3d-preview", "animIndex") ?? 0;
        if (String(animIndex) !== String(this.animIndex)) this.updateAnimation();
    }

    refreshAura() {
        this.auraRange = this.document.getFlag("levels-3d-preview", "auraRange") ?? 0;
        this.auraColor = this.document.getFlag("levels-3d-preview", "auraColor") ?? "#ffffff";
        if (this.aura) {
            this.aura.effect?.removeFromParent();
            this.aura.material2?.dispose();
            this.aura = null;
        }
        this.drawAura();
    }

    refreshParticles() {
        const particleData = this.getParticleData();
        if (particleData.type === "none" && this.particleData.type === "none") return;
        this.particleData = particleData;
        game.Levels3DPreview.particleSystem.stop(this.particleEffectId);
        this.particleEffect = null;
        if (particleData.type !== "none") this.initParticle();
    }

    refreshScale() {
        const scale = this.document.getFlag("levels-3d-preview", "scale") ?? 1;
        if (!scale || scale === this.scale || this.isMedallion) return;
        if (!this.model || !this.hitbox || Object.values(this.shaders).some((s) => s?.enabled)) return this.redraw();
        const ratio = scale / this.scale;
        this.scale = scale;
        const model = this.model;
        if (this.proneHandler.proneInit) {
            model.position.copy(this.proneHandler.originalPosition);
            model.rotation.copy(this.proneHandler.originalRotation);
        }
        this.animateProne = false;
        const fixed = new THREE.Vector3(this.offsetX / factor, this.offsetY / factor + (this._baseTopOffset ?? 0), this.offsetZ / factor);
        model.scale.multiplyScalar(ratio);
        model.position.sub(fixed).multiplyScalar(ratio).add(fixed);
        this.proneHandler = {};
        this.setUpProne();
        const size = this._size.clone().multiplyScalar(ratio);
        const hitboxY = this.offsetY / factor;
        this.hitbox.geometry.dispose();
        this.hitbox.geometry = new THREE.BoxGeometry(size.x, size.y, size.z);
        this.hitbox.geometry.computeBoundingBox();
        this.hitbox.position.y = hitboxY + (this.hitbox.position.y - hitboxY) * ratio;
        this._size = size;
        this.bb.width *= ratio;
        this.bb.height *= ratio;
        this.bb.depth *= ratio;
        this._mergedGeometry?.dispose();
        this._mergedGeometry = null;
        const boundingBoxDepth = ((this.baseLosHeight - this.document.elevation) * canvas.scene.dimensions.size) / canvas.dimensions.distance / factor;
        this.boundingMesh.geometry.dispose();
        this.boundingMesh.geometry = new THREE.BoxGeometry((this.baseDocumentWidth * canvas.grid.size) / factor, boundingBoxDepth, (this.baseDocumentHeight * canvas.grid.size) / factor);
        this.boundingMesh.position.set(0, boundingBoxDepth / 2, 0);
        if (this.light) this.light.light3d.position.set(0, this.d / 2, 0);
        this.setReticule();
        this.drawTargets();
        this.drawName();
        this.drawBars();
        this.drawEffects();
        this.dispatchDrawHeightIndicator();
        if (this.particleData.type !== "none") this.refreshParticles();
        this.setPosition();
    }

    async initShaders() {
        await this._parent.shaderHandler.applyShader(this.model, this, this.shaders);
    }

    get particleEffectId() {
        return "Token." + this.document.id;
    }

    getMergedGeometry() {
        if (this._mergedGeometry) return this._mergedGeometry;
        const prevPosition = this.model.parent.position.clone();
        const prevRotation = this.model.parent.rotation.clone();
        this.model.parent.position.set(0, 0, 0);
        this.model.parent.rotation.set(0, 0, 0);

        this.model.parent.updateMatrix();
        this.model.parent.updateMatrixWorld(true);
        this.model.updateMatrixWorld(true);
        const mergedMesh = meshesToSingleMesh([this.model]);

        this._mergedGeometry = mergedMesh.geometry;

        this.model.parent.position.copy(prevPosition);
        this.model.parent.rotation.copy(prevRotation);

        return this._mergedGeometry;
    }

    initParticle() {
        if (!getQuality().enabled) return;
        if (this.document.hidden && !this.document.getFlag("levels-3d-preview", "enableParticleHidden")) return;
        const particleData = this.particleData;
        const size = (Math.max(this.w, this.h) * factor) / canvas.grid.size;
        const centerSize = particleData.radius / canvas.scene.dimensions.distance;
        this.particleEffect = new Particle3D(particleData.type);
        this.particleEffect
            .name(this.particleEffectId)
            .sprite(particleData.sprite)
            .scale(particleData.scale)
            .color(particleData.color.split(","), particleData.color2 ? particleData.color2.split(",") : undefined)
            .duration(Infinity)
            .presetIntensity(particleData.presetIntensity)
            .emitterSize(particleData.position === "center" ? centerSize : size)
            .attach()
            .to(this.placeable);
        if (particleData.position === "surface") this.particleEffect.meshSurface();
        this.particleEffect.start(false);
    }

    getParticleData() {
        return {
            type: this.document.getFlag("levels-3d-preview", "ParticleType") ?? "none",
            sprite: this.document.getFlag("levels-3d-preview", "ParticleSprite") ?? "",
            emitterScale: 1,
            scale: this.document.getFlag("levels-3d-preview", "ParticleScale") ?? 1,
            color: this.document.getFlag("levels-3d-preview", "ParticleColor") ?? "#ffffff",
            color2: this.document.getFlag("levels-3d-preview", "ParticleColor2") ?? "#ffffff",
            presetIntensity: this.document.getFlag("levels-3d-preview", "ParticleIntensity") ?? 1,
            radius: this.document.getFlag("levels-3d-preview", "ParticleRadius") || Math.max(this.baseDocumentWidth, this.baseDocumentHeight) * canvas.scene.grid.distance,
            position: this.document.getFlag("levels-3d-preview", "ParticlePosition") ?? "surface",
        };
    }

    get h() {
        return this._size.z;
    }

    get w() {
        return this._size.x;
    }

    get d() {
        return this._size.y;
    }

    get headFast() {
        return {
            x: this.mesh.position.x,
            y: this.mesh.position.y + this.d,
            z: this.mesh.position.z,
        };
    }

    get head() {
        return new THREE.Vector3(this.mesh.position.x, this.mesh.position.y + this.d, this.mesh.position.z);
    }

    get mid() {
        return new THREE.Vector3(this.mesh.position.x, this.mesh.position.y + this.d / 2, this.mesh.position.z);
    }

    get radius() {
        return Math.min(this.baseDocumentWidth / factor, this.baseDocumentHeight / factor) / 2.1;
    }

    static setHooks() {
        Hooks.on("refreshToken", (token, renderFlags) => {
            if (!game.Levels3DPreview?._active) return;
            if (token.isPreview) return;
            const token3d = game.Levels3DPreview.tokens[token.id];
            if (!token3d || token3d.isCaptured || token3d.token !== token) return;
            token3d.renderFlags.set({
                refreshNameplate: renderFlags.refreshNameplate,
                refreshBars: renderFlags.refreshBars,
                refreshEffects: renderFlags.redrawEffects || renderFlags.refreshEffects,
                refreshBorder: renderFlags.refreshBorder || renderFlags.refreshState,
                refreshTarget: renderFlags.refreshTarget,
                refreshPosition: true,
            });
        });

        Hooks.on("updateToken", (tokenDocument, changed) => {
            const L = game.Levels3DPreview;
            if (!L._active) return;
            const id = tokenDocument.id;
            if ("level" in changed && tokenDocument.parent?.isView) {
                const here = tokenDocument.includedInLevel?.(canvas.level) ?? tokenDocument.level === canvas.level?.id;
                if (!here) {
                    awaitingDraw.delete(id);
                    L.tokens[id]?.destroy();
                    pendingLoads.get(id)?.destroy();
                    delete L.tokens[id];
                } else if (!L.tokens[id] && !pendingLoads.has(id)) {
                    if (tokenDocument.object) Token3D.reload(L, tokenDocument.object);
                    else awaitingDraw.add(id);
                }
            }
            const token3d = L.tokens[id] ?? pendingLoads.get(id);
            if (!token3d || token3d._destroyed) return;
            const wasFreeMode = changed.flags?.[MODULE_ID]?.wasFreeMode;
            if (wasFreeMode !== undefined) token3d.wasFreeMode = !!wasFreeMode;
            const flags = Token3D.getUpdateRenderFlags(changed);
            if (!foundry.utils.isEmpty(flags)) token3d.renderFlags.set(flags);
        });

        function isFlying(tokenDocument) {
            if (!tokenDocument.actor) return false;
            const statuses = Array.from(tokenDocument.actor.statuses);
            return statuses.some((s) => s.toLowerCase().includes("fly"));
        }

        Hooks.on("preUpdateToken", (tokenDocument, updates) => {
            if (!game.Levels3DPreview._active || game.user.isGM) return;
            const flag = canvas.scene.flags["levels-3d-preview"]?.grounding;
            if (!flag) return;
            if (isFlying(tokenDocument) && flag === "notFlying") return;
            if (!("x" in updates) && !("y" in updates) && !("elevation" in updates)) return;
            const x = (updates.x ?? tokenDocument.x) + tokenDocument.width * (canvas.grid.size / 2);
            const y = (updates.y ?? tokenDocument.y) + tokenDocument.height * (canvas.grid.size / 2);
            const token3d = game.Levels3DPreview.tokens[tokenDocument.id];
            const height = token3d ? (token3d.baseLosHeight ?? tokenDocument.elevation) - tokenDocument.elevation : 0;
            const elevation = (updates.elevation ?? tokenDocument.elevation) + height;
            const collision = game.Levels3DPreview.interactionManager.computeSightCollision({ x, y, z: elevation }, { x, y, z: -100000 });
            if (!collision) return;
            const pos2d = coords3d.pos3DToCanvas(collision);
            const distanceFromGround = (updates.elevation ?? tokenDocument.elevation) - pos2d.z;
            const maxDist = canvas.scene.dimensions.distance * 0.5;
            if (distanceFromGround > maxDist) {
                ui.notifications.error(game.i18n.localize("levels3dpreview.errors.tokenNotGrounded"));
                return false;
            }
        });

        Hooks.on("targetToken", (user, token) => {
            if (game.Levels3DPreview?._active) game.Levels3DPreview.tokens[token.id]?.renderFlags.set({ refreshTarget: true });
        });

        Hooks.on("drawToken", (token) => {
            if (!awaitingDraw.delete(token.id)) return;
            const L = game.Levels3DPreview;
            if (L?._active && !token.isPreview && !L.tokens[token.id] && !pendingLoads.has(token.id)) Token3D.reload(L, token);
        });

        Hooks.on("createToken", (tokenDocument) => {
            if (game.Levels3DPreview?._active && tokenDocument.object) game.Levels3DPreview.addToken(tokenDocument.object);
        });

        Hooks.on("deleteToken", (tokenDocument) => {
            if (game.Levels3DPreview?._active) game.Levels3DPreview.tokens[tokenDocument.id]?.destroy();
        });

        const refreshCombatHighlights = () => {
            if (!game.Levels3DPreview?._active) return;
            for (const token3d of Object.values(game.Levels3DPreview.tokens)) token3d.refreshCombatHighlight();
        };
        for (const hook of ["updateCombat", "deleteCombat", "createCombat", "deleteCombatant", "updateCombatant", "combatStart"]) Hooks.on(hook, refreshCombatHighlights);

        Hooks.on("pasteToken", (copy, data) => {
            if (game.Levels3DPreview?._active) {
                const pos = game.Levels3DPreview.interactionManager.canvas2dMousePosition;
                if (!pos) return;
                data.forEach((td) => (td.elevation = pos.z));
            }
        });

        Hooks.on("renderTokenHUD", (hud) => {
            if (!game.Levels3DPreview?._active) return;
            const token3d = game.Levels3DPreview.tokens[hud.object.id];
            const tokenAnimations = game.Levels3DPreview.CONFIG.tokenAnimations;
            const effectsElement = hud.element.querySelector(`[data-palette="effects"]`);
            if (!token3d || !effectsElement) return;
            const height = effectsElement.offsetHeight;

            let taMenuHtml = `<div class="control-icon" data-action="3d-animations">
                <i class="fas fa-magic" title="${game.i18n.localize(`levels3dpreview.tokenAnimations.title`)}" data-action="3d-animations"></i>
                <div class="status-effects-3d" style="transform: translateY(${height}px);">`;

            const shaders = token3d.shaders;
            for (const [shaderId, shader] of Object.entries(game.Levels3DPreview.shaderHandler.shaderLib)) {
                if (shaderId === "defaults") continue;
                const item = document.createElement("i");
                item.innerHTML = shader.icon;
                item.className = `effect-control ` + item.querySelector("i")?.className;
                item.innerHTML = "";
                item.style.fontSize = "20px";
                item.style.textAlign = "center";
                item.style.lineHeight = "24px";
                item.classList.toggle("active", !!shaders[shaderId]?.enabled);
                item.dataset.shaderId = shaderId;
                item.dataset.tooltip = game.i18n.localize(`levels3dpreview.shaders.${shaderId}.name`);
                taMenuHtml += item.outerHTML;
            }

            const itemsCount = (Object.values(game.Levels3DPreview.shaderHandler.shaderLib).length - 1) % 4;
            for (let i = 0; i < itemsCount; i++) {
                taMenuHtml += `<hr>`;
            }

            for (let anim of Object.values(tokenAnimations)) {
                if (anim.icon.includes(".")) {
                    taMenuHtml += `<img class="effect-control" src="${anim.icon}" data-tooltip="${anim.name}" data-anim-id="${anim.id}">`;
                } else {
                    taMenuHtml += `<i class="${anim.icon ?? "fas fa-magic"} effect-control" data-tooltip="${anim.name}" data-anim-id="${anim.id}"></i>`;
                }
            }

            if (token3d.mixerAnimations?.length > 1) {
                const currentAnim = token3d.animIndex;
                for (let i = 0; i < token3d.mixerAnimations.length; i++) {
                    const modelAnim = token3d.mixerAnimations[i];
                    const name = modelAnim.name || "A";
                    const firstLetter = name.charAt(0).toUpperCase();
                    taMenuHtml += `<i class="effect-control${i === currentAnim ? " active" : ""}" style="line-height: 24px;" data-tooltip="${modelAnim.name}" data-anim-index="${i}">${firstLetter}</i>`;
                }
            }

            taMenuHtml += `</div></div>`;
            const taMenu = document.createElement("div");
            taMenu.innerHTML = taMenuHtml;
            const taMenuElement = taMenu.firstChild;

            taMenuElement.addEventListener("click", (e) => {
                e.preventDefault();
                if (e.target.dataset.action !== "3d-animations") return;
                const statusEffects = taMenuElement.querySelector(".status-effects-3d");
                taMenuElement.classList.toggle("active");
                statusEffects.classList.toggle("active");

                // Refresh active shaders
                const currentShaders = game.Levels3DPreview.tokens[hud.object.id].shaders;
                taMenuElement.querySelectorAll(".effect-control").forEach((el) => {
                    const shaderId = el.dataset.shaderId;
                    if (!shaderId) return;
                    el.classList.toggle("active", !!currentShaders[shaderId]?.enabled);
                });
            });

            taMenuElement.addEventListener("click", async (e) => {
                const effectControl = e.target.closest(".effect-control");
                if (!effectControl) return;

                const animId = effectControl.dataset.animId;
                const animIndex = effectControl.dataset.animIndex;
                const shaderId = effectControl.dataset.shaderId;

                if (shaderId) {
                    await hud.object.document.setFlag("levels-3d-preview", `shaders.${shaderId}.enabled`, !effectControl.classList.contains("active"));
                    effectControl.classList.toggle("active");
                } else if (animId) {
                    game.Levels3DPreview.playTokenAnimation(hud.object.id, animId);
                } else if (animIndex !== undefined) {
                    taMenuElement.querySelectorAll(".effect-control").forEach((el) => el.classList.remove("active"));
                    await hud.object.document.setFlag("levels-3d-preview", "animIndex", animIndex);
                    effectControl.classList.add("active");
                }
            });

            effectsElement.insertAdjacentElement("afterend", taMenuElement);
        });
    }
}
