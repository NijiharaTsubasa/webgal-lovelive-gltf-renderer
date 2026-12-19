import test from 'node:test';
import assert from 'node:assert/strict';
import { ParameterStore, ParameterPlayer } from '../src/garupa/player.js';
import * as THREE from 'three';
import { CharacterRenderer } from '../src/character-renderer.js';

test('parameter storage supports weighted set/add/multiply without clipping source values', () => {
  const store = new ParameterStore({ value: 2 }, { value: { min: -1, max: 1 } });
  store.setParamFloat('value', 4, .5);
  assert.equal(store.getParamFloat('value'), 3);
  store.addToParamFloat('value', 2, .5);
  assert.equal(store.getParamFloat('value'), 4);
  store.multParamFloat('value', 3, .5);
  assert.equal(store.getParamFloat('value'), 8);
  assert.equal(store.getParamFloat('missing'), 0);
  assert.equal(store.getModelContext().getParamMax('value'), 1);
  assert.throws(() => store.setParamFloat('value', Infinity), /非有限参数/);
});

function runtime() {
  class Queue {
    startMotion(motion) { this.motion = motion; }
    stopAllMotions() { this.motion = null; }
    updateParam(store) { if (!this.motion) return false; this.motion.update(store); return true; }
  }
  return {
    MotionQueueManager: Queue,
    AMotion: class {},
    Live2DMotion: { loadMotion: () => ({ setFadeIn() {}, setFadeOut() {}, update() {} }) },
    UtSystem: { getUserTimeMSec: () => 1234 },
  };
}

test('motion configuration applies snake-case fades and defaults independently', () => {
  const sdk = runtime(), fades = [];
  sdk.Live2DMotion.loadMotion = () => ({
    setFadeIn(value) { fades.push(['in', value]); },
    setFadeOut(value) { fades.push(['out', value]); },
  });
  const player = new ParameterPlayer(sdk, { defaults: {}, ranges: {} });
  player.setMotion('# fps=30\n', { fade_in: 150, fade_out: 250 });
  player.setMotion('# fps=30\n', { fade_in: 0, fade_out: -1 });
  player.setMotion('# fps=30\n');
  assert.deepEqual(fades, [
    ['in', 150], ['out', 250], ['in', 500], ['out', 500], ['in', 500], ['out', 500],
  ]);
});

test('host queue orchestration preserves baseline, transient controls and scoped clocks', () => {
  const sdk = runtime(), getter = sdk.UtSystem.getUserTimeMSec;
  const player = new ParameterPlayer(sdk, { defaults: {}, ranges: {} });
  player.motionQueue.startMotion({ update(store) {
    assert.equal(sdk.UtSystem.getUserTimeMSec(), 100250);
    store.setParamFloat('PARAM_EYE_L_OPEN', .4);
  } });
  player.expressionQueue.startMotion({ update(store) { store.setParamFloat('PARAM_EYE_L_OPEN', .8); } });
  player.speech = .6;
  player.update(.25);
  assert.equal(player.baseline.PARAM_EYE_L_OPEN, .4);
  assert.equal(player.parameters.PARAM_EYE_L_OPEN, .8);
  assert.equal(player.parameters.PARAM_MOUTH_OPEN_Y, .6);
  assert.ok(Object.isFrozen(player.parameters));
  assert.equal(sdk.UtSystem.getUserTimeMSec, getter);
  player.motionQueue.updateParam = () => { throw new Error('queue failure'); };
  assert.throws(() => player.update(.1), /queue failure/);
  assert.equal(sdk.UtSystem.getUserTimeMSec, getter);
});

test('leaving parameter animation clears its saved face values while retaining expression and host inputs', () => {
  const player = new ParameterPlayer(runtime(), { defaults: {}, ranges: {} });
  player.motionQueue.startMotion({ update(store) {
    store.setParamFloat('PARAM_EYE_L_OPEN', .69);
    store.setParamFloat('PARAM_EYE_R_SMILE', 1);
    store.setParamFloat('PARAM_BROW_L_Y', .8);
    store.setParamFloat('PARAM_MOUTH_FORM_01', -.7);
  } });
  player.update(1);
  assert.equal(player.baseline.PARAM_EYE_L_OPEN, .69);
  const character = new CharacterRenderer({ renderer: {}, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() });
  character.behaviors = { setMotion() {} };
  character.parameterPlayer = player;
  character.pendingMotion = { generation: character.motionGeneration };
  character.applyPendingMotion();
  // An empty idle expression cannot overwrite a prior motion's eye values.
  player.expressionQueue.startMotion({ update() {} });
  player.update(1);
  assert.equal(player.parameters.PARAM_EYE_L_OPEN, 1);
  assert.equal(player.parameters.PARAM_EYE_R_SMILE, 0);
  assert.equal(player.parameters.PARAM_BROW_L_Y, 0);
  assert.equal(player.parameters.PARAM_MOUTH_FORM_01, 0);
  player.expressionQueue.startMotion({ update(store) { store.setParamFloat('PARAM_EYE_L_OPEN', .75); } });
  player.blink = .2;
  player.speech = .4;
  player.update(.1);
  assert.equal(player.parameters.PARAM_EYE_L_OPEN, .75 * .8);
  assert.equal(player.parameters.PARAM_MOUTH_OPEN_Y, .4);
});

test('parameter animation retains saved values between queue samples until explicitly leaving that mode', () => {
  const player = new ParameterPlayer(runtime(), { defaults: {}, ranges: {} });
  player.motionQueue.startMotion({ update(store) { store.setParamFloat('PARAM_EYE_L_OPEN', .69); } });
  player.update(1);
  player.setMotion('next parameter motion');
  player.update(.1);
  assert.equal(player.parameters.PARAM_EYE_L_OPEN, .69);
});

test('natural motion follows the held MTN pose without accumulating or affecting native motion', () => {
  const character = new CharacterRenderer({ renderer: {}, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera() });
  character.root = new THREE.Group();
  character.config = { humanoidScale: 1 };
  character.configureParameterPlayback({ runtime: runtime(), live2dNaturalMotion: 'breath' });
  const player = character.ensureParameterPlayer();
  character.pendingMotion = { generation: character.motionGeneration, parameterText: 'PARAM_IMPORT=37',
    entry: { name: 'idle', component: {} } };
  character.evaluatePose(0);
  player.motionQueue.stopAllMotions();
  character.evaluatePose(3.2345 / 4);
  assert.equal(player.parameters.PARAM_BREATH, 1);
  assert.equal(player.parameters.PARAM_ANGLE_X, player.baseline.PARAM_ANGLE_X);
  character.live2dNaturalMotion = 'breathAndSway';
  character.evaluatePose(0);
  const held = player.parameters;
  assert.notEqual(held.PARAM_ANGLE_X, player.baseline.PARAM_ANGLE_X);
  character.evaluatePose(0);
  assert.deepEqual(player.parameters, held);
  character.setLive2DPoseParameters({ PARAM_BREATH: .25, PARAM_ANGLE_X: 10 });
  character.evaluatePose(.1);
  assert.equal(player.parameters.PARAM_BREATH, .25);
  assert.equal(player.parameters.PARAM_ANGLE_X, 10);
  character.stopMotion();
  character.evaluatePose(.1);
  character.motion = { update() {}, dispose() {} };
  character.evaluatePose(.1);
  assert.equal(player.parameters.PARAM_BREATH, player.defaults.PARAM_BREATH);
  assert.equal(player.parameters.PARAM_ANGLE_X, player.defaults.PARAM_ANGLE_X);
  character.dispose();
});

test('pose editing samples the current parameter frame and preserves native 3D motion', async () => {
  const scene = new THREE.Scene();
  const character = new CharacterRenderer({ renderer: {}, scene, camera: new THREE.PerspectiveCamera() });
  const root = new THREE.Group();
  const head = new THREE.Bone();
  head.name = 'Head';
  root.add(head);
  scene.add(root);
  character.root = root;
  character.config = { humanoidScale: 1 };
  const frames = [];
  let restored = 0;
  character.configureParameterPlayback({ runtime: runtime(), adapters: {
    factory: async () => context => ({
      poseParameterRanges: context.getPoseParameterRanges(['PARAM_EYE_L_OPEN', 'PARAM_EYE_L_SMILE']),
      apply(parameters, frame) { frames.push({ parameters, open: frame.eyeOpen.L }); },
      restore() { restored++; },
      dispose() {},
    }),
  } });
  const data = await character.getLive2DPoseData();
  assert.deepEqual(data.parts, []);
  assert.ok(data.params.some(({ id }) => id === 'PARAM_ANGLE_X'));
  assert.ok(data.params.some(({ id }) => id === 'PARAM_EYE_L_OPEN'));
  assert.ok(!data.params.some(({ id }) => id === 'PARAM_CHEEK'));
  await character.setLive2DPoseParameters({ PARAM_ANGLE_X: 15, PARAM_EYE_L_OPEN: .2, PARAM_CHEEK: 1 }, null, .5);
  character.parameterPlayer.setMotion('PARAM_IMPORT=47');
  character.parameterPlayer.expressionQueue.startMotion({ update(store) {
    store.setParamFloat('PARAM_EYE_L_OPEN', .8);
    store.setParamFloat('PARAM_EYE_L_SMILE', 1);
  } });
  character.evaluatePose(0);
  const posedHead = head.quaternion.clone();
  assert.ok(!posedHead.equals(new THREE.Quaternion()));
  assert.equal(frames[0].parameters.PARAM_EYE_L_OPEN, .5);
  assert.equal(frames[0].parameters.PARAM_CHEEK, 0);
  assert.equal(frames[0].open, .559401);
  assert.equal(character.parameterPlayer.baseline.PARAM_EYE_L_OPEN, 1);

  character.motion = { update() { head.quaternion.identity(); }, dispose() {} };
  character.evaluatePose(0);
  assert.equal(frames.length, 1);
  assert.ok(restored > 0);
  assert.ok(head.quaternion.equals(new THREE.Quaternion()));
  character.motion = null;
  character.evaluatePose(0);
  assert.ok(head.quaternion.equals(posedHead));
  character.setLive2DPoseParameters(null);
  character.evaluatePose(0);
  assert.ok(head.quaternion.equals(new THREE.Quaternion()));
  assert.equal(character.parameterPlayer.parameters.PARAM_EYE_L_OPEN, .8);
  character.dispose();
});

test('source eye opening uses the composed parameter frame and follows motion changes', () => {
  const sdk = runtime();
  sdk.Live2DMotion.loadMotion = (bytes) => {
    assert.doesNotMatch(new TextDecoder().decode(bytes), /PARAM_IMPORT/);
    return {
      setFadeIn() {},
      setFadeOut() {},
      update(store) {
        store.setParamFloat('PARAM_EYE_L_OPEN', .5);
        store.setParamFloat('PARAM_EYE_R_OPEN', 2);
      },
    };
  };
  const player = new ParameterPlayer(sdk, { defaults: {}, ranges: {} });
  player.setMotion('PARAM_IMPORT=47');
  player.expressionQueue.startMotion({ update(store) { store.setParamFloat('PARAM_EYE_L_SMILE', 1); } });
  player.update(0);
  assert.equal(player.parameters.PARAM_EYE_L_OPEN, .5);
  assert.equal(player.parameters.PARAM_EYE_R_OPEN, 2);
  assert.deepEqual(player.eyeOpen, { L: .559401, R: 1.275441 });
  assert.equal(player.store.getModelContext().getParamMax('PARAM_EYE_R_OPEN'), 2);

  player.motionQueue.stopAllMotions(); // The finished queue leaves its baseline.
  player.update(0);
  assert.equal(player.eyeOpen.L, .559401);

  for (const text of ['# untagged', 'PARAM_IMPORT=47.2', 'PARAM_IMPORT=41', 'PARAM_IMPORT=42', 'PARAM_IMPORT=43', 'PARAM_IMPORT=44', 'PARAM_IMPORT=45', 'PARAM_IMPORT=51', 'PARAM_IMPORT=47\nPARAM_IMPORT=36']) {
    player.setMotion(text);
    player.update(0);
    assert.deepEqual(player.eyeOpen, { L: .5, R: 2 });
    assert.equal(player.store.getModelContext().getParamMax('PARAM_EYE_R_OPEN'), 1.5);
  }

  player.setMotion('PARAM_IMPORT=36');
  player.update(0);
  assert.equal(player.eyeOpen.L, .872503);
  player.setMotion(null);
  player.resetMotionParameters();
  player.update(0);
  assert.deepEqual(player.eyeOpen, { L: 1, R: 1 });
});
