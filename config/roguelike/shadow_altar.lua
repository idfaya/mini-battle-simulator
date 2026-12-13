local ShadowAltar = {
    battleId = 101006,
    title = "暗影祭坛",
    targetId = 910016,
}

function ShadowAltar.BuildGrid(entrySide)
    local vertical = entrySide == "north" or entrySide == "south"
    local function point(x, y)
        return {
            x = entrySide == "east" and 9 - x or x,
            y = entrySide == "north" and 7 - y or y,
        }
    end
    return {
        walls = vertical and { point(3, 3), point(6, 3) } or { point(4, 2), point(4, 5) },
        right = vertical and { point(4, 3), point(2, 2), point(6, 2) }
            or { point(4, 3), point(6, 2), point(6, 5) },
        holdRight = { [3] = true },
        entrySide = entrySide,
    }
end

return ShadowAltar
