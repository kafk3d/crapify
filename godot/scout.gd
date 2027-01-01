extends RefCounted
## Written into the copy by crapify. Notes which test gets to which marked line.

static var _tests: PackedStringArray = []
static var _lock: Mutex = Mutex.new()
static var _marks: Array[StringName] = []


static func note(mark: int) -> void:
	_lock.lock()
	var test: String = OS.get_environment("CRAPIFY_TEST")
	if test == "" and OS.get_thread_caller_id() == OS.get_main_thread_id():
		test = _running()
	var name: StringName = StringName("crapify_%d" % mark)
	if not Engine.has_meta(name):
		Engine.set_meta(name, true)
		_marks.append(name)
		var file: FileAccess = FileAccess.open(CRAPIFY_LOG, FileAccess.READ_WRITE)
		if file != null:
			file.seek_end()
			file.store_string("%d\t%s\n" % [mark, test])
			file.close()
	_lock.unlock()


## GUT and gdUnit4 keep the suite that is running in the tree.
static func _running() -> String:
	if _tests.is_empty():
		_tests = OS.get_environment("CRAPIFY_TESTS").split("\n", false)
	var tree: SceneTree = Engine.get_main_loop() as SceneTree
	if tree == null or tree.root == null:
		return ""
	var open: Array[Node] = [tree.root]
	while not open.is_empty():
		var node: Node = open.pop_back()
		var script: Script = node.get_script() as Script
		if script != null and script.resource_path in _tests:
			if not node.has_meta(&"crapify"):
				node.set_meta(&"crapify", true)
				node.tree_exiting.connect(_forget)
			return script.resource_path
		open.append_array(node.get_children())
	return ""


## The next suite has to be noted again.
static func _forget() -> void:
	for name: StringName in _marks:
		Engine.remove_meta(name)
	_marks.clear()
