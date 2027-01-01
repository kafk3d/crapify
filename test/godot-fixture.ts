/** A small Godot game with plain test scripts, and gaps that are known. */
export const game = {
	'.gitignore': '.godot/\n',
	'project.godot':
		'config_version=5\n\n[application]\n\nconfig/name="crapify test game"\nrun/main_scene="res://main.tscn"\n\n[debug]\n\n' +
		[
			'untyped_declaration',
			'unsafe_method_access',
			'unsafe_call_argument',
			'return_value_discarded'
		]
			.map(w => `gdscript/warnings/${w}=2\n`)
			.join(''),
	'main.tscn':
		'[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
	'main.gd': `extends Node

const Purse: GDScript = preload("res://scripts/purse.gd")
const Saves: GDScript = preload("res://scripts/saves.gd")


func _ready() -> void:
	print(Purse.new().gold)
`,
	'scripts/purse.gd': `class_name Purse
extends RefCounted

signal changed

var gold: int = 10


## Checked by a test.
func pay(price: int) -> bool:
	if price > gold:
		return false
	gold -= price
	return true


## Runs in a test that looks at nothing.
func share(people: int) -> float:
	return float(gold) / people


## No test gets here.
func empty(left: int, right: int) -> int:
	return maxi(left, right) if left < right else 0
`,
	'scripts/saves.gd': `class_name Saves
extends RefCounted


static func write(text: String, really: bool) -> void:
	if not really or text == "":
		return
	var file: FileAccess = FileAccess.open("user://game.save", FileAccess.WRITE)
	var _done: bool = file.store_string(text)
`,
	'build/pack.py': 'def pack(a, b):\n    return a if a < 5 and b else b\n',
	'tools/look.gd': `extends SceneTree


func _initialize() -> void:
	for i: int in range(0, 3 - 1):
		print(i)
	quit()
`,
	'tests/purse_test.gd': `extends SceneTree


func _initialize() -> void:
	var purse: Purse = Purse.new()
	var bad: int = 0
	bad += int(not purse.pay(10))
	bad += int(purse.pay(1))
	var _each: float = purse.share(4)
	print("purse: %d BAD" % bad if bad else "purse: fine")
	quit(mini(bad, 1))
`,
	'tests/saves_test.gd': `extends SceneTree


func _initialize() -> void:
	Saves.write("new", true)
	quit(0 if FileAccess.get_file_as_string("user://game.save") == "new" else 1)
`,
	'tests/never_ends_test.gd': `extends SceneTree


func _initialize() -> void:
	var purse: Purse = null
	print(purse.gold)
	quit()
`,
	'tests/always_red_test.gd': `extends SceneTree


func _initialize() -> void:
	var _paid: bool = Purse.new().pay(1)
	quit(1)
`
};
