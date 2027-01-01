extends SceneTree
## Written into the copy by crapify. Does Godot accept a changed script at all?


func _initialize() -> void:
	for row: String in FileAccess.get_file_as_string(OS.get_environment("CRAPIFY_LIST")).split("\n", false):
		var part: PackedStringArray = row.split("\t")
		var script: GDScript = load(part[1]) as GDScript
		var result: int = -1
		if script != null:
			script.source_code = FileAccess.get_file_as_string(part[2])
			result = script.reload(true)
		print("\nCRAPIFY\t", part[0], "\t", result)
	quit()
