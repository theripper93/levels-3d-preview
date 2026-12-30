import { Box3, Matrix4, Mesh, Ray, SkinnedMesh, Vector3 } from "three";

const indices = new WeakMap();
const nativeIntersections = Mesh.prototype._computeIntersections;
const point = new Vector3();
const center = new Vector3();
const bounds = new Box3();
const bindRay = new Ray();
const inverse = new Matrix4();
const matrices = [];
const pending = [];

function version(attribute) {
    return attribute?.data?.version ?? attribute?.version;
}

function* buildIndex(entry) {
    const [position, skinIndex, skinWeight, index] = entry.attributes;
    const count = index?.count ?? position.count;
    const box = new Box3();
    for (let i = 0; i < position.count; i++) {
        box.expandByPoint(point.fromBufferAttribute(position, i));
        if (i % 1024 === 0) yield;
    }
    const size = box.getSize(new Vector3());
    const divisions = Math.min(64, Math.ceil(Math.cbrt(count / 36)));
    const scale = new Vector3(divisions / (size.x || 1), divisions / (size.y || 1), divisions / (size.z || 1));
    const cells = new Map();
    const bones = new Set();
    let weightError = 0;
    for (let i = 0; i < count; i += 3) {
        if (i % 768 === 0) yield;
        center.setScalar(0);
        for (let j = i; j < i + 3; j++) center.add(point.fromBufferAttribute(position, index ? index.getX(j) : j));
        center.multiplyScalar(1 / 3).sub(box.min).multiply(scale).floor();
        const key = center.x + 128 * center.y + 16384 * center.z;
        let cell = cells.get(key);
        if (!cell) cells.set(key, cell = { triangles: [], boxes: new Map() });
        cell.triangles.push(i);
        for (let j = i; j < i + 3; j++) {
            const vertex = index ? index.getX(j) : j;
            point.fromBufferAttribute(position, vertex);
            let sum = 0;
            for (let k = 0; k < 4; k++) {
                const weight = skinWeight.getComponent(vertex, k);
                if (weight === 0) continue;
                if (!(weight > 0)) return;
                sum += weight;
                const bone = skinIndex.getComponent(vertex, k);
                bones.add(bone);
                let boneBox = cell.boxes.get(bone);
                if (!boneBox) cell.boxes.set(bone, boneBox = new Box3());
                boneBox.expandByPoint(point);
            }
            if (Math.abs(sum - 1) > 0.001) return;
            weightError = Math.max(weightError, Math.abs(sum - 1));
        }
    }
    entry.bones = [...bones];
    entry.weightError = weightError;
    let processed = 0;
    for (const cell of cells.values()) {
        if (++processed % 128 === 0) yield;
        cell.parts = [];
        for (const [bone, box] of cell.boxes) {
            cell.parts.push({ bone, center: box.getCenter(new Vector3()), half: box.getSize(new Vector3()).multiplyScalar(0.5) });
        }
        delete cell.boxes;
    }
    entry.cells = [...cells.values()];
}

function scheduleBuild() {
    if (globalThis.requestIdleCallback) requestIdleCallback(buildSlice, { timeout: 250 });
    else setTimeout(buildSlice, 16);
}

function buildSlice(deadline) {
    const end = performance.now() + 3;
    do {
        const { geometry, entry, builder } = pending[0];
        if (indices.get(geometry) !== entry || builder.next().done) pending.shift();
    } while (pending.length && performance.now() < end && (!deadline || deadline.didTimeout || deadline.timeRemaining() > 0));
    if (pending.length) scheduleBuild();
}

export function prepareSkinnedPicking(geometry) {
    const { position, skinIndex, skinWeight } = geometry.attributes;
    const count = geometry.index?.count ?? position?.count;
    if (!position || !skinIndex || !skinWeight || count < 3000 || count % 3 || geometry.morphAttributes.position?.length) return;
    const attributes = [position, skinIndex, skinWeight, geometry.index];
    const current = indices.get(geometry);
    if (current && attributes.every((a, i) => a === current.attributes[i] && version(a) === current.versions[i])) return current;
    const entry = { attributes, versions: attributes.map(version) };
    indices.set(geometry, entry);
    pending.push({ geometry, entry, builder: buildIndex(entry) });
    if (pending.length === 1) scheduleBuild();
    return entry;
}

function expandPosedBounds(part) {
    const matrix = matrices[part.bone];
    const e = matrix.elements;
    const { x, y, z } = part.half;
    point.copy(part.center).applyMatrix4(matrix);
    for (let axis = 0; axis < 3; axis++) {
        const radius = Math.abs(e[axis]) * x + Math.abs(e[axis + 4]) * y + Math.abs(e[axis + 8]) * z;
        const value = point.getComponent(axis);
        bounds.min.setComponent(axis, Math.min(bounds.min.getComponent(axis), value - radius));
        bounds.max.setComponent(axis, Math.max(bounds.max.getComponent(axis), value + radius));
    }
}

function skinnedIntersections(raycaster, intersects, ray) {
    const geometry = this.geometry;
    const entry = prepareSkinnedPicking(geometry);
    const range = geometry.drawRange;
    if (
        !entry?.cells ||
        range.start % 3 ||
        this.getVertexPosition !== SkinnedMesh.prototype.getVertexPosition ||
        this.applyBoneTransform !== SkinnedMesh.prototype.applyBoneTransform ||
        (Array.isArray(this.material) && geometry.groups.some((group, i, groups) => group.start % 3 || (i && group.start < groups[i - 1].start + groups[i - 1].count)))
    ) {
        return nativeIntersections.call(this, raycaster, intersects, ray);
    }
    for (const bone of entry.bones) {
        const matrix = matrices[bone] ??= new Matrix4();
        matrix.multiplyMatrices(this.skeleton.bones[bone].matrixWorld, this.skeleton.boneInverses[bone]).multiply(this.bindMatrix);
    }
    if (!this.bindMatrixInverse.determinant()) return nativeIntersections.call(this, raycaster, intersects, ray);
    bindRay.copy(ray).applyMatrix4(inverse.copy(this.bindMatrixInverse).invert());
    const candidates = [];
    for (const cell of entry.cells) {
        bounds.makeEmpty();
        for (const part of cell.parts) expandPosedBounds(part);
        const extent = Math.max(bounds.min.length(), bounds.max.length());
        bounds.expandByScalar((entry.weightError + 1e-10) * (1 + extent));
        if (bindRay.intersectsBox(bounds)) for (const offset of cell.triangles) candidates.push(offset);
    }
    if (!candidates.length) return;
    candidates.sort((a, b) => a - b);
    const view = Object.create(this);
    view.geometry = Object.create(geometry);
    const slice = view.geometry.drawRange = { start: 0, count: 0 };
    const first = intersects.length;
    for (let i = 0; i < candidates.length; i++) {
        slice.start = Math.max(range.start, candidates[i]);
        while (candidates[i + 1] === candidates[i] + 3) i++;
        slice.count = Math.min(range.start + range.count, candidates[i] + 3) - slice.start;
        if (slice.count > 0) nativeIntersections.call(view, raycaster, intersects, ray);
    }
    for (let i = first; i < intersects.length; i++) intersects[i].object = this;
}

SkinnedMesh.prototype._computeIntersections = skinnedIntersections;
