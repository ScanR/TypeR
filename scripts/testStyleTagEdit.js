// A style's tag written or changed on the line in use: its style is chosen at
// once, without going to another line and back
const assert = require('assert');
const { reducer, initial } = require('./helpers/loadContext')();

const style = (id, prefixes) => ({ id, name: id, folder: null, textProps: {}, prefixes });
let state = initial;
for (const item of [style('main', []), style('sfx', ['SFX:']), style('shout', ['!!'])]) state = reducer(state, { type: 'saveStyle', data: item });
state = reducer(state, { type: 'setCurrentStyleId', id: 'main' });
state = reducer(state, { type: 'setText', text: 'One\nHello\nThree' });
state = reducer(state, { type: 'setCurrentLineIndex', index: 1 });
assert.strictEqual(state.currentStyleId, 'main');

// The tag added on the line: its style at once
state = reducer(state, { type: 'setText', text: 'One\nSFX: Hello\nThree' });
assert.strictEqual(state.currentLineIndex, 1);
assert.strictEqual(state.currentStyleId, 'sfx', 'the tag written on the line in use chooses its style');

// Another tag: the other style
state = reducer(state, { type: 'setText', text: 'One\n!!Hello\nThree' });
assert.strictEqual(state.currentStyleId, 'shout', 'a changed tag chooses its own style');

// The tag removed: back to the style in use before it
state = reducer(state, { type: 'setText', text: 'One\nHello\nThree' });
assert.strictEqual(state.currentStyleId, 'main', 'without its tag, the line goes back to the style before');

// A style picked by hand stays while the tag stays the same
state = reducer(state, { type: 'setText', text: 'One\nSFX: Hello\nThree' });
state = reducer(state, { type: 'setCurrentStyleId', id: 'main' });
state = reducer(state, { type: 'setText', text: 'One\nSFX: Hello there\nThree' });
assert.strictEqual(state.currentStyleId, 'main', 'typing in the line keeps the style picked by hand');

// Another line's tag changed: the line in use keeps its style
state = reducer(state, { type: 'setText', text: 'SFX: One\nSFX: Hello there\nThree' });
assert.strictEqual(state.currentStyleId, 'main');

// Overlapping marks: keep the full match and use style order only for ties.
const bubble = style('bubble', ['b', 'B']);
const thought = style('thought', ['bp', 'Bp', 'BP']);
const duplicate = style('duplicate', ['bp']);
for (const styles of [[bubble, thought, duplicate], [thought, bubble, duplicate]]) {
  const { lines } = reducer({ ...initial, styles }, { type: 'setText', text: 'bp …?\nBp Hello\nBP Hi\nb No' });
  assert.deepStrictEqual(lines.map(line => [line.style.id, line.stylePrefix, line.text]), [
    ['thought', 'bp', '…?'],
    ['thought', 'Bp', 'Hello'],
    ['thought', 'BP', 'Hi'],
    ['bubble', 'b', 'No'],
  ]);
}

console.log('style tag edit tests passed');
